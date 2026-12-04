'use strict';
/**
 * View-once capture.
 *
 * WhatsApp removes view-once media from its servers after it has been opened,
 * so the only reliable moment to fetch it is when the message arrives. This
 * module starts that download immediately, keeps the bytes in memory only,
 * bounds the total size and time, and exposes a short wait so `.vv` does not
 * race the download.
 *
 * Nothing is written to disk. If capture did not happen (bot offline, media
 * already expired, unsupported type), the caller gets a clear failure instead
 * of a fake success.
 */
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const TTL_MS = Math.max(1, Number(process.env.VIEWONCE_CACHE_MIN || 120)) * 60000;
const MAX_TOTAL = Math.max(5, Number(process.env.VIEWONCE_CACHE_MB || 40)) * 1024 * 1024;
const MAX_ENTRIES = Math.max(10, Number(process.env.VIEWONCE_CACHE_MAX || 100));
const LIMITS = {
  imageMessage: 15 * 1024 * 1024,
  videoMessage: 40 * 1024 * 1024,
  audioMessage: 10 * 1024 * 1024,
  documentMessage: 15 * 1024 * 1024,
};
const cache = new Map();   // id -> { status, item, promise, at }
let total = 0;

function findViewOnce(message) {
  const content = message?.message;
  if (!content) return null;
  const wrapped = content.viewOnceMessageV2?.message
    || content.viewOnceMessageV2Extension?.message
    || content.viewOnceMessage?.message;
  const inner = wrapped || content;
  for (const type of ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage']) {
    if (inner[type] && (wrapped || inner[type].viewOnce)) return { type, node: inner[type] };
  }
  return null;
}

function release(entry) {
  if (!entry) return;
  const bytes = entry.item?.buffer?.length || 0;
  if (bytes) total = Math.max(0, total - bytes);
  entry.item = null;
}

function evict() {
  const now = Date.now();
  for (const [id, entry] of cache) {
    if (now - entry.at > TTL_MS) {
      release(entry);
      cache.delete(id);
    }
  }
  while ((total > MAX_TOTAL || cache.size > MAX_ENTRIES) && cache.size) {
    const [id, entry] = cache.entries().next().value;
    release(entry);
    cache.delete(id);
  }
}

async function downloadNode(type, node, limit = LIMITS[type] || 15 * 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  const stream = await downloadContentFromMessage(node, type.replace('Message', ''));
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error('View-once media is larger than the cache limit.'), { code: 'TOO_LARGE' });
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function capture(message) {
  if (!message?.key?.id || message.key.fromMe) return Promise.resolve(null);
  const id = message.key.id;
  const existing = cache.get(id);
  if (existing) return existing.promise || Promise.resolve(existing.item || null);

  const found = findViewOnce(message);
  if (!found) return Promise.resolve(null);

  const entry = { status: 'pending', item: null, promise: null, at: Date.now() };
  const limit = LIMITS[found.type] || 15 * 1024 * 1024;
  entry.promise = (async () => {
    try {
      const declared = Number(found.node.fileLength) || 0;
      if (declared > limit) throw Object.assign(new Error('View-once media is too large.'), { code: 'TOO_LARGE' });
      const buffer = await downloadNode(found.type, found.node, limit);
      if (!buffer.length || buffer.length > limit) throw Object.assign(new Error('View-once media is empty or too large.'), { code: 'INVALID' });
      const item = {
        kind: found.type.replace('Message', ''),
        buffer,
        caption: found.node.caption || '',
        mimetype: found.node.mimetype || '',
        fileName: found.node.fileName || '',
        ptt: !!found.node.ptt,
        sender: message.key.participant || message.key.remoteJid,
        chat: message.key.remoteJid,
        pushName: message.pushName || '',
        at: Date.now(),
      };
      entry.status = 'ready';
      entry.item = item;
      entry.at = Date.now();
      total += buffer.length;
      evict();
      return item;
    } catch (err) {
      entry.status = 'failed';
      entry.error = err?.code || 'FAILED';
      entry.at = Date.now();
      return null;
    }
  })();
  cache.set(id, entry);
  evict();
  return entry.promise;
}

/** Wait briefly for an in-flight capture (WhatsApp can deliver the quote first). */
async function waitFor(id, timeoutMs = 4000) {
  evict();
  const entry = id ? cache.get(id) : null;
  if (!entry) return null;
  if (entry.status === 'ready') return entry.item;
  if (entry.status === 'failed') return null;
  if (!entry.promise) return null;
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); });
  try { return await Promise.race([entry.promise, timeout]); }
  finally { clearTimeout(timer); }
}

function get(id) {
  evict();
  const entry = id ? cache.get(id) : null;
  return entry?.status === 'ready' ? entry.item : null;
}

function status(id) {
  const entry = id ? cache.get(id) : null;
  return entry ? { status: entry.status, error: entry.error || '' } : { status: 'missing' };
}

function stats() {
  return { entries: cache.size, bytes: total, maxBytes: MAX_TOTAL, ttlMinutes: Math.round(TTL_MS / 60000) };
}

setInterval(evict, 10 * 60000).unref?.();

module.exports = { capture, downloadNode, findViewOnce, get, stats, status, waitFor };
