'use strict';
/**
 * Central security helpers.
 *
 * Everything that fetches a URL supplied by a chat message, a scraped page or
 * an environment variable goes through this module. The rules are deliberately
 * conservative:
 *
 *   - only http/https, no embedded credentials;
 *   - every redirect hop is re-validated (a public URL may redirect to 169.254.169.254);
 *   - localhost / private / link-local / metadata / benchmark ranges are refused;
 *   - requests have a timeout, a redirect limit and a response-size limit.
 *
 * DNS rebinding can never be fully solved at the URL layer alone (the name is
 * resolved once for the check and again by the socket). This closes the common
 * SSRF paths and is documented as a remaining risk in docs/SECURITY-AUDIT.md.
 */
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { Transform } = require('stream');

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a == null ? '' : a));
  const right = Buffer.from(String(b == null ? '' : b));
  if (left.length !== right.length || left.length === 0) return false;
  try { return crypto.timingSafeEqual(left, right); } catch { return false; }
}

function ipv4Parts(ip) {
  const parts = String(ip).split('.').map(Number);
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function isPrivateIpv4(ip) {
  const p = ipv4Parts(ip);
  if (!p) return true;
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(ip) {
  const value = String(ip).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (value === '::' || value === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(value)) return true;          // fc00::/7 unique local
  if (/^fe[89ab][0-9a-f]:/.test(value)) return true;          // fe80::/10 link local
  if (/^ff[0-9a-f]{2}:/.test(value)) return true;             // multicast
  if (/^2001:db8:/.test(value)) return true;                 // documentation
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const mappedHex = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  // NAT64 / 6to4 can carry an IPv4 destination; inspect the embedded address.
  const nat64 = value.match(/^64:ff9b::(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (nat64) return isPrivateIpv4(nat64[1]);
  return false;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) return isPrivateIpv6(ip);
  return true;
}

function parseHttpUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); }
  catch { throw Object.assign(new Error('Invalid URL.'), { code: 'BAD_URL' }); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw Object.assign(new Error('Only http and https URLs are allowed.'), { code: 'BAD_PROTOCOL' });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('URLs with embedded credentials are not allowed.'), { code: 'BAD_URL' });
  }
  return url;
}

function hostAllowed(hostname, allowedHosts) {
  if (!allowedHosts || !allowedHosts.length) return true;
  const host = String(hostname || '').toLowerCase().replace(/^\.+|\.+$/g, '');
  return allowedHosts.some(entry => {
    const allowed = String(entry || '').toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!allowed) return false;
    return host === allowed || host.endsWith(`.${allowed}`);
  });
}

/** Validate a URL, its host allowlist and all resolved addresses. */
async function assertPublicUrl(raw, { allowedHosts, allowPrivateHosts = false } = {}) {
  const url = parseHttpUrl(raw);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw Object.assign(new Error('URL has no host.'), { code: 'BAD_URL' });
  if (!allowPrivateHosts) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
      throw Object.assign(new Error('Private hosts are not allowed.'), { code: 'BLOCKED_HOST' });
    }
    if (net.isIP(host)) {
      if (isPrivateIp(host)) throw Object.assign(new Error('Private addresses are not allowed.'), { code: 'BLOCKED_HOST' });
    } else {
      const addresses = await dns.lookup(host, { all: true }).catch(() => {
        throw Object.assign(new Error('Could not resolve the host.'), { code: 'DNS' });
      });
      if (!addresses.length || addresses.some(a => isPrivateIp(a.address))) {
        throw Object.assign(new Error('The host resolves to a private address.'), { code: 'BLOCKED_HOST' });
      }
    }
  }
  if (!hostAllowed(host, allowedHosts)) {
    throw Object.assign(new Error('This host is not allowed.'), { code: 'HOST_NOT_ALLOWED' });
  }
  return url;
}

function combineSignals(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' })), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason || new Error('Aborted'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * fetch() with manual redirect handling so every hop is validated.
 * Returns { response, url }; the body is not consumed.
 */
async function safeFetch(raw, options = {}) {
  const {
    method = 'GET',
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = MAX_REDIRECTS,
    maxBytes = DEFAULT_MAX_BYTES,
    allowedHosts,
    allowPrivateHosts = false,
    signal,
  } = options;

  if (typeof fetch !== 'function') throw new Error('fetch is not available in this Node.js runtime');
  let current = String(raw);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertPublicUrl(current, { allowedHosts, allowPrivateHosts });
    const guard = combineSignals(signal, timeoutMs);
    let response;
    try {
      response = await fetch(url, { method, headers, redirect: 'manual', signal: guard.signal });
    } catch (err) {
      guard.cleanup();
      if (err?.code === 'TIMEOUT' || guard.signal.aborted) {
        throw Object.assign(new Error('Request timed out.'), { code: 'TIMEOUT' });
      }
      throw Object.assign(new Error('Network request failed.'), { code: 'NETWORK', cause: err });
    }
    guard.cleanup();

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      if (!location) throw Object.assign(new Error('Redirect without a location.'), { code: 'REDIRECT' });
      current = new URL(location, url).toString();
      continue;
    }

    const length = Number(response.headers.get('content-length') || 0);
    if (maxBytes && length > maxBytes) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw Object.assign(new Error('Response is larger than the allowed limit.'), { code: 'TOO_LARGE' });
    }
    return { response, url: url.toString() };
  }
  throw Object.assign(new Error('Too many redirects.'), { code: 'REDIRECT' });
}

async function readBodyLimited(body, maxBytes) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (maxBytes && total > maxBytes) {
        throw Object.assign(new Error('Response is larger than the allowed limit.'), { code: 'TOO_LARGE' });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks);
}

async function safeFetchBuffer(raw, options = {}) {
  const { response, url } = await safeFetch(raw, options);
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { code: 'HTTP', status: response.status, url });
  const buffer = await readBodyLimited(response.body, options.maxBytes || DEFAULT_MAX_BYTES);
  return { buffer, response, url };
}

async function safeFetchText(raw, options = {}) {
  const result = await safeFetchBuffer(raw, options);
  return { text: result.buffer.toString(options.encoding || 'utf8'), response: result.response, url: result.url };
}

/** A Transform that fails the stream when the byte limit is exceeded. */
function limitStream(maxBytes, onBytes) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (maxBytes && total > maxBytes) return callback(Object.assign(new Error('Stream is larger than the allowed limit.'), { code: 'TOO_LARGE' }));
      if (typeof onBytes === 'function') onBytes(total);
      callback(null, chunk);
    },
  });
}

function sanitizeFileName(name, fallback = 'file') {
  let value = String(name == null ? '' : name)
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
  if (!value) value = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value)) value = `_${value}`;
  return value || fallback;
}

/** Join a user/plugin supplied relative path under a fixed base directory. */
function safeJoin(base, child) {
  const root = require('path').resolve(base);
  const target = require('path').resolve(root, String(child || ''));
  if (target !== root && !target.startsWith(root + require('path').sep)) {
    throw Object.assign(new Error('Path escapes the allowed directory.'), { code: 'PATH_TRAVERSAL' });
  }
  return target;
}

const REDACT_PATTERNS = [
  [/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GOOGLE_KEY]'],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]'],
  [/((?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi, '$1[REDACTED]'],
  [/((?:cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]'],
  [/((?:token|api[_-]?key|secret|password|passwd|pwd|session[_-]?id)\s*[:=]\s*)[^\s&,;]+/gi, '$1[REDACTED]'],
  [/\b(?:SID|HSID|SSID|SAPISID|APISID|LOGIN_INFO)=([^;\s]+)/g, '[REDACTED_COOKIE]'],
];

function redact(value) {
  let text = typeof value === 'string' ? value : String(value == null ? '' : value);
  for (const [pattern, replacement] of REDACT_PATTERNS) text = text.replace(pattern, replacement);
  return text;
}

/** Error text that is safe to show to a chat user. */
function userMessage(err, fallback = 'The request failed.') {
  const message = redact(String(err?.message || err || fallback));
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  MAX_REDIRECTS,
  assertPublicUrl,
  constantTimeEqual,
  hostAllowed,
  isPrivateIp,
  limitStream,
  parseHttpUrl,
  readBodyLimited,
  redact,
  safeFetch,
  safeFetchBuffer,
  safeFetchText,
  safeJoin,
  sanitizeFileName,
  userMessage,
};
