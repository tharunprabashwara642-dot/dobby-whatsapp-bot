'use strict';
/**
 * Auto-forward captured view-once media to the owner's own self-chat.
 *
 * WhatsApp shows view-once media only once and removes it afterwards, so the
 * copy captured on arrival is the only reliable version. The relay keeps the
 * chat clean and never posts in the chat where the media was sent.
 */
const { jidNormalizedUser } = require('@whiskeysockets/baileys');

const MAX_SENT_IDS = 2000;
const sentIds = new Set();

function alreadySent(id) {
  if (!id) return false;
  if (sentIds.has(id)) return true;
  sentIds.add(id);
  if (sentIds.size > MAX_SENT_IDS) sentIds.delete(sentIds.values().next().value);
  return false;
}

function timeLabel(ms = Date.now()) {
  try {
    return new Date(ms).toLocaleString('en-GB', {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    });
  } catch { return ''; }
}

function numberFrom(jid) {
  return String(jid || '').split('@')[0].split(':')[0];
}

async function chatLabel(sock, message) {
  const chat = message?.key?.remoteJid || '';
  if (!chat.endsWith('@g.us')) return 'Private chat';
  const meta = await sock.groupMetadata(chat).catch(() => null);
  return meta?.subject ? `Group · ${meta.subject}` : 'Group chat';
}

function captionFor(item, message, place) {
  const sender = item.sender || message?.key?.participant || message?.key?.remoteJid || '';
  const who = item.pushName ? `${item.pushName} (+${numberFrom(sender)})` : `+${numberFrom(sender)}`;
  return [
    '👁️ *View-once saved*',
    `👤 From: ${who}`,
    `📍 ${place}`,
    `🕒 ${timeLabel(item.at || Date.now())}`,
    item.caption ? `💬 Caption: ${String(item.caption).slice(0, 500)}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * Send one captured item to the owner's self-chat.
 * Returns true only when WhatsApp accepted the send.
 */
async function relay(sock, item, message) {
  if (!item?.buffer?.length) return false;
  const id = message?.key?.id;
  if (alreadySent(id)) return false;
  const owner = jidNormalizedUser(sock.user?.id || '');
  if (!owner) return false;

  const place = await chatLabel(sock, message);
  const caption = captionFor(item, message, place);

  try {
    if (item.kind === 'image') {
      await sock.sendMessage(owner, { image: item.buffer, caption });
    } else if (item.kind === 'video') {
      await sock.sendMessage(owner, { video: item.buffer, caption, mimetype: item.mimetype || 'video/mp4' });
    } else if (item.kind === 'document') {
      await sock.sendMessage(owner, {
        document: item.buffer,
        fileName: item.fileName || 'view-once',
        mimetype: item.mimetype || 'application/octet-stream',
        caption,
      });
    } else {
      await sock.sendMessage(owner, {
        audio: item.buffer,
        mimetype: item.mimetype || 'audio/ogg; codecs=opus',
        ptt: false,
      });
      await sock.sendMessage(owner, { text: caption });
    }
    return true;
  } catch (err) {
    console.warn('[view-once relay] send failed:', err?.message || err);
    return false;
  }
}

module.exports = { relay, captionFor, timeLabel, alreadySent };
