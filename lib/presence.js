'use strict';
/**
 * Runtime presence controller.
 *
 * Presence belongs to the WhatsApp account, not to a command handler. This
 * module keeps one refresh timer per connected socket and can be switched at
 * runtime by `.online on` / `.online off` without touching message handling,
 * downloads, commands or the connection itself.
 *
 * Platform limitation: if another device on the same WhatsApp account is
 * online, the account may still appear online. A linked device cannot hide
 * the presence of the whole account.
 */
const envDefault = () => String(process.env.ALWAYS_ONLINE || 'true').toLowerCase() !== 'false';
let enabled = envDefault();
const sockets = new Map();
const timers = new Map();

function announce(id) {
  if (!enabled) return;
  const sock = sockets.get(id);
  if (!sock) return;
  sock.sendPresenceUpdate('available').catch(() => { });
}

function startTimer(id) {
  clearInterval(timers.get(id));
  if (!enabled || !sockets.has(id)) return;
  announce(id);
  const timer = setInterval(() => announce(id), 60000);
  timer.unref?.();
  timers.set(id, timer);
}

function attach(id, sock) {
  sockets.set(id, sock);
  startTimer(id);
}

function detach(id) {
  clearInterval(timers.get(id));
  timers.delete(id);
  sockets.delete(id);
}

/** Change the runtime switch. Returns the new value. */
function set(value) {
  enabled = Boolean(value);
  for (const id of sockets.keys()) {
    if (enabled) {
      startTimer(id);
    } else {
      clearInterval(timers.get(id));
      timers.delete(id);
      const sock = sockets.get(id);
      if (sock) sock.sendPresenceUpdate('unavailable').catch(() => { });
    }
  }
  return enabled;
}

/** Apply the switch for one socket only (used after a reconnect). */
function applyTo(id) {
  if (!sockets.has(id)) return;
  if (enabled) startTimer(id);
  else sockets.get(id)?.sendPresenceUpdate('unavailable').catch(() => { });
}

module.exports = {
  get online() { return enabled; },
  set,
  attach,
  detach,
  applyTo,
  envDefault,
  status() { return { enabled, sockets: sockets.size }; },
};
