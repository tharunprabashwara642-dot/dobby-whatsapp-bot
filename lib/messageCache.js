'use strict';
/**
 * Bounded cache for anti-delete / anti-edit notices.
 *
 * Only metadata and a short text preview are kept. Media is never stored here.
 * The cache is in memory by default; `ANTIDELETE_PERSIST_METADATA=true` also
 * writes a capped, 0600 JSON snapshot so a restart does not erase every notice.
 * That file contains private message text, so it stays on the owner's volume
 * and is documented as a privacy-sensitive opt-in.
 */
const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = Math.max(100, Number(process.env.ANTIDELETE_CACHE_MAX || 2000));
const TTL_MS = Math.max(5 * 60 * 1000, Number(process.env.ANTIDELETE_CACHE_TTL_MIN || 24 * 60) * 60000);
const PERSIST = String(process.env.ANTIDELETE_PERSIST_METADATA || 'false').toLowerCase() === 'true';
const PERSIST_MAX = Math.min(MAX_ENTRIES, 500);
const FILE = path.join(process.env.STORAGE_DIR || path.join(__dirname, '..'), 'data', 'anti-delete-cache.json');

const cache = new Map();          // message id -> metadata
const seenUpdates = new Map();    // event fingerprint -> timestamp
const deleteCounts = new Map();
const editCounts = new Map();
let saveTimer = null;

function load() {
  if (!PERSIST) return;
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const entry of Array.isArray(saved?.entries) ? saved.entries : []) {
      if (!entry?.id || !entry?.at || Date.now() - Number(entry.at) > TTL_MS) continue;
      cache.set(entry.id, entry);
    }
  } catch { /* first run or unreadable file */ }
}

function persist() {
  if (!PERSIST) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const entries = [...cache.values()]
        .sort((a, b) => b.at - a.at)
        .slice(0, PERSIST_MAX);
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const tmp = `${FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), entries }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, FILE);
      try { fs.chmodSync(FILE, 0o600); } catch { /* Windows may ignore mode */ }
    } catch { /* best effort */ }
  }, 1500);
  saveTimer.unref?.();
}

function prune() {
  const now = Date.now();
  for (const [id, entry] of cache) {
    if (now - Number(entry.at || 0) > TTL_MS) cache.delete(id);
  }
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  for (const [fingerprint, at] of seenUpdates) if (now - at > 10 * 60000) seenUpdates.delete(fingerprint);
  if (deleteCounts.size > 5000) deleteCounts.clear();
  if (editCounts.size > 5000) editCounts.clear();
}

function remember(entry) {
  if (!entry?.id) return null;
  prune();
  cache.delete(entry.id);                       // refresh insertion order (LRU-ish)
  cache.set(entry.id, { ...entry, at: entry.at || Date.now() });
  persist();
  return cache.get(entry.id);
}

function get(id) {
  prune();
  return id ? cache.get(id) || null : null;
}

function touch(id, patch = {}) {
  const entry = cache.get(id);
  if (!entry) return null;
  Object.assign(entry, patch);
  persist();
  return entry;
}

function remove(id) { cache.delete(id); persist(); }

/** Return false when this update was already handled (duplicate Baileys event). */
function firstUpdate(fingerprint) {
  prune();
  if (!fingerprint) return true;
  if (seenUpdates.has(fingerprint)) return false;
  seenUpdates.set(fingerprint, Date.now());
  return true;
}

function recordDelete(sender) {
  const key = String(sender || 'unknown');
  const count = (deleteCounts.get(key) || 0) + 1;
  deleteCounts.set(key, count);
  return count;
}

function recordEdit(sender) {
  const key = String(sender || 'unknown');
  const count = (editCounts.get(key) || 0) + 1;
  editCounts.set(key, count);
  return count;
}

function stats() {
  return { entries: cache.size, max: MAX_ENTRIES, ttlMinutes: Math.round(TTL_MS / 60000), persistent: PERSIST };
}

setInterval(prune, 10 * 60000).unref?.();
load();

module.exports = { firstUpdate, get, persist, prune, recordDelete, recordEdit, remember, remove, stats, touch, TTL_MS };
