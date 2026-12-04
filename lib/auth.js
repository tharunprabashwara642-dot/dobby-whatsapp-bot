'use strict';
/**
 * Single source of truth for owner authorization.
 *
 * A command is owner-only when its registration says `fromMe: true`. The
 * dispatcher calls `authorizePlugin()` before the plugin function runs, and
 * plugins that need a second check call `assertOwner()`. WhatsApp's own
 * `key.fromMe` flag is signed by the server; the configured owner number is the
 * fallback for messages sent from the owner's other linked devices.
 */
const { constantTimeEqual } = require('./security');

function normalizeNumber(value) {
  return String(value == null ? '' : value).replace(/\D/g, '');
}

function isOwner({ fromMe, senderNumber, ownerNumber, botNumber } = {}) {
  if (fromMe === true) return true;
  const sender = normalizeNumber(senderNumber);
  if (!sender) return false;
  const owner = normalizeNumber(ownerNumber);
  if (owner && sender === owner) return true;
  // The bot's own number is the owner by definition on a personal assistant.
  const bot = normalizeNumber(botNumber);
  return Boolean(bot && sender === bot);
}

function authorizePlugin(plugin, ctx) {
  if (!plugin?.fromMe) return { ok: true };
  if (isOwner(ctx)) return { ok: true };
  return { ok: false, message: '⛔ This is an owner-only command.' };
}

function assertOwner(ctx, reply) {
  if (isOwner(ctx)) return true;
  if (typeof reply === 'function') reply('⛔ This is an owner-only command.').catch?.(() => {});
  return false;
}

function tokenMatches(given, expected) {
  const secret = String(expected == null ? '' : expected);
  if (!secret) return false;
  return constantTimeEqual(given, expected);
}

module.exports = { assertOwner, authorizePlugin, isOwner, normalizeNumber, tokenMatches };
