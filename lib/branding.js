'use strict';
/**
 * Brand identity for dobby.
 *
 * - One source of truth for the display name, tagline and maker credit.
 * - The banner image is sent once per chat, on the first `.menu` or `.alive`,
 *   then never again (the chat is remembered in a small JSON file).
 * - Nothing here touches WhatsApp session files.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

const NAME = String(config.BOT_NAME || 'dobby').trim() || 'dobby';
const TAGLINE = String(process.env.BRAND_TAGLINE || 'WhatsApp Assistant').trim();
const MAKER = String(config.OWNER_NAME || 'Tharun Prabashwara').trim();
const MAX_SEEN = 500;

function dataDir() {
  return path.join(process.env.STORAGE_DIR || path.join(__dirname, '..'), 'data');
}
function seenFile() {
  return path.join(dataDir(), 'branding-seen.json');
}

let cache = null;
function load() {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(fs.readFileSync(seenFile(), 'utf8'));
    cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    cache = {};
  }
  return cache;
}
function save() {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    const entries = Object.entries(cache || {}).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, MAX_SEEN);
    cache = Object.fromEntries(entries);
    fs.writeFileSync(seenFile(), JSON.stringify(cache), { mode: 0o600 });
  } catch (err) {
    console.warn('[branding] could not save banner state:', err?.message || err);
  }
}

/** True only the first time this account + chat asks for a banner. */
function hasSeen(accountId, chatId) {
  const key = `${accountId || 'default'}:${chatId || 'unknown'}`;
  return !!load()[key];
}

function markSeen(accountId, chatId) {
  const key = `${accountId || 'default'}:${chatId || 'unknown'}`;
  const seen = load();
  if (seen[key]) return false;
  seen[key] = Date.now();
  save();
  return true;
}

/** True only the first time this account + chat asks for a banner. */
function take(accountId, chatId) {
  if (hasSeen(accountId, chatId)) return false;
  return markSeen(accountId, chatId);
}

/** Local PNG, an explicit override, or ALIVE_IMG as a last resort. */
function bannerSource() {
  const explicit = String(process.env.BRAND_BANNER_IMG || '').trim();
  if (explicit) {
    if (/^https?:\/\//i.test(explicit)) return { url: explicit };
    if (fs.existsSync(explicit)) return { file: explicit };
    console.warn('[branding] BRAND_BANNER_IMG does not exist:', explicit);
  }
  const asset = path.join(__dirname, '..', 'assets', 'branding', 'dobby-banner.png');
  if (fs.existsSync(asset)) return { file: asset };
  if (config.ALIVE_IMG) return { url: config.ALIVE_IMG };
  return null;
}

function hasBanner() {
  return !!bannerSource();
}

function defaultCaption() {
  return `*${NAME}* — ${TAGLINE}\n_Built by ${MAKER}_`;
}

/** Send the banner image. Returns false (never throws) when it cannot be sent. */
async function sendBanner(sock, jid, { quoted, caption } = {}) {
  const src = bannerSource();
  if (!src || !jid || typeof sock?.sendMessage !== 'function') return false;
  try {
    const image = src.file ? fs.readFileSync(src.file) : { url: src.url };
    await sock.sendMessage(jid, { image, caption: caption || defaultCaption() }, quoted ? { quoted } : undefined);
    return true;
  } catch (err) {
    console.warn('[branding] banner send failed:', err?.message || err);
    return false;
  }
}

/**
 * Send the banner only the first time this chat sees the bot.
 * The chat is remembered only after a successful send, so a temporary failure
 * is retried on the next command instead of being lost forever.
 */
async function announceOnce(sock, context, { caption } = {}) {
  if (!context?.from) return false;
  if (hasSeen(context.accountId, context.from)) return false;
  const sent = await sendBanner(sock, context.from, { quoted: context.quoted, caption });
  if (sent) markSeen(context.accountId, context.from);
  return sent;
}

module.exports = {
  NAME,
  TAGLINE,
  MAKER,
  defaultCaption,
  hasBanner,
  sendBanner,
  announceOnce,
  hasSeen,
  markSeen,
  take,
  seenFile,
  bannerSource,
};
