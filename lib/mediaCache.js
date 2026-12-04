'use strict';
/**
 * Bounded in-memory cache for media that anti-delete may need to resend.
 *
 * WhatsApp deletes the media keys once a message is revoked, so the bytes must
 * be fetched when the message arrives. This module keeps a small, strictly
 * bounded copy in RAM (never on disk) and evicts the oldest items when the
 * budget or TTL is exceeded.
 *
 * Scope is controlled by ANTIDELETE_MEDIA_MODE:
 *   all      - every chat the bot receives (default)
 *   private  - private chats only
 *   off      - disabled
 */
const { downloadContentFromMessage, getContentType } = require('@whiskeysockets/baileys');

const MODE = String(process.env.ANTIDELETE_MEDIA_MODE || 'all').toLowerCase();
const TTL_MS = Math.max(1, Number(process.env.ANTIDELETE_MEDIA_TTL_MIN || 45)) * 60000;
const MAX_TOTAL = Math.max(5, Number(process.env.ANTIDELETE_MEDIA_CACHE_MB || 80)) * 1024 * 1024;
const MAX_ENTRIES = Math.max(10, Number(process.env.ANTIDELETE_MEDIA_CACHE_MAX || 200));
const LIMITS = {
  imageMessage: 10 * 1024 * 1024,
  videoMessage: 20 * 1024 * 1024,
  audioMessage: 8 * 1024 * 1024,
  documentMessage: 10 * 1024 * 1024,
  stickerMessage: 2 * 1024 * 1024,
};
const VIEW_ONCE_WRAPPERS = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']);
const UNWRAP_KEYS = ['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage', 'deviceSentMessage'];

const cache = new Map();   // id -> { status, item, promise, at }
let total = 0;

function enabled() {
  return MODE !== 'off';
}

function scopeAllows(chat) {
  if (MODE === 'all') return true;
  if (MODE === 'private') return !String(chat || '').endsWith('@g.us');
  return false;
}

/** Remove envelopes WhatsApp uses around ordinary media. */
function unwrap(content) {
  let current = content;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const type = getContentType(current);
    if (!UNWRAP_KEYS.includes(type)) break;
    current = current[type]?.message;
  }
  return current;
}

function findMedia(message) {
  const content = message?.message;
  if (!content) return null;
  // View-once is owned by lib/viewonce.js; never download it twice.
  const topType = getContentType(content);
  if (VIEW_ONCE_WRAPPERS.has(topType)) return null;
  const inner = unwrap(content);
  if (!inner) return null;
  const type = getContentType(inner);
  if (!LIMITS[type]) return null;
  return { type, node: inner[type] };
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
    if (now - entry.at > TTL_MS && entry.status !== 'pending') {
      release(entry);
      cache.delete(id);
    }
  }
  while ((total > MAX_TOTAL || cache.size > MAX_ENTRIES) && cache.size) {
    const [id, entry] = cache.entries().next().value;
    if (entry.status === 'pending') { cache.delete(id); continue; }
    release(entry);
    cache.delete(id);
  }
}

async function download(node, kind, limit) {
  const chunks = [];
  let bytes = 0;
  const stream = await downloadContentFromMessage(node, kind);
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error('Media is larger than the anti-delete cache limit.'), { code: 'TOO_LARGE' });
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function capture(message) {
  if (!enabled()) return Promise.resolve(null);
  if (!message?.key?.id || message.key.fromMe) return Promise.resolve(null);
  const chat = message.key.remoteJid || '';
  if (!scopeAllows(chat)) return Promise.resolve(null);
  if (chat === 'status@broadcast') return Promise.resolve(null);

  const id = message.key.id;
  const existing = cache.get(id);
  if (existing) return existing.promise || Promise.resolve(existing.item || null);

  const found = findMedia(message);
  if (!found) return Promise.resolve(null);

  const limit = LIMITS[found.type] || 10 * 1024 * 1024;
  const declared = Number(found.node.fileLength) || 0;
  if (declared > limit) return Promise.resolve(null);

  const entry = { status: 'pending', item: null, promise: null, at: Date.now() };
  entry.promise = (async () => {
    try {
      const buffer = await download(found.node, found.type.replace('Message', ''), limit);
      if (!buffer.length) throw Object.assign(new Error('Empty media.'), { code: 'EMPTY' });
      entry.status = 'ready';
      entry.item = {
        kind: found.type.replace('Message', ''),
        buffer,
        mimetype: found.node.mimetype || '',
        fileName: found.node.fileName || '',
        caption: found.node.caption || '',
        ptt: !!found.node.ptt,
      };
      entry.at = Date.now();
      total += buffer.length;
      evict();
      return entry.item;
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

/** Wait briefly for a capture that is still downloading. */
async function waitFor(id, timeoutMs = 3000) {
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

function stats() {
  return { entries: cache.size, bytes: total, maxBytes: MAX_TOTAL, ttlMinutes: Math.round(TTL_MS / 60000), mode: MODE };
}

setInterval(evict, 5 * 60000).unref?.();

module.exports = { capture, enabled, evict, get, stats, waitFor };
