'use strict';
/**
 * Temporary-file handling and media validation.
 *
 * Downloads are written into a unique directory, validated by size and magic
 * bytes, and removed in a finally block. Nothing here trusts a file extension
 * supplied by a remote server.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function createTempDir(prefix = 'dobby-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTree(target) {
  if (!target) return;
  try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 2 }); } catch { /* best effort */ }
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function readHead(file, bytes = 64) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function ascii(buf, start, length) {
  return String(buf.subarray(start, start + length).toString('latin1'));
}

/** Detect a container/codec family from the first bytes, never from the name. */
function detectMedia(file) {
  const head = readHead(file, 64);
  if (head.length < 4) return 'empty';
  if (ascii(head, 4, 4) === 'ftyp') {
    const brand = ascii(head, 8, 4).toLowerCase();
    if (brand === 'qt  ') return 'mov';
    if (brand.startsWith('m4a') || brand.startsWith('mp4a')) return 'm4a';
    return 'mp4';
  }
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
  if (ascii(head, 0, 4) === 'OggS') return 'ogg';
  if (ascii(head, 0, 4) === 'fLaC') return 'flac';
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WAVE') return 'wav';
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return 'mp3';
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (head[0] === 0x89 && ascii(head, 1, 3) === 'PNG') return 'png';
  if (ascii(head, 0, 4) === 'GIF8') return 'gif';
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') return 'webp';
  return 'unknown';
}

const AUDIO_KINDS = new Set(['mp3', 'm4a', 'ogg', 'flac', 'wav', 'webm']);
const VIDEO_KINDS = new Set(['mp4', 'mov', 'webm']);
const IMAGE_KINDS = new Set(['jpg', 'png', 'gif', 'webp']);

/**
 * Validate a downloaded media file.
 * @param {string} file
 * @param {object} options
 * @param {'audio'|'video'|'image'|'any'} options.kind
 * @param {number} options.maxBytes
 * @param {number} options.minBytes
 * @returns {{kind:string,size:number,extension:string}}
 */
function validateMedia(file, { kind = 'any', maxBytes = 0, minBytes = 512 } = {}) {
  const size = fileSize(file);
  if (!size) throw Object.assign(new Error('The downloaded file is empty.'), { code: 'EMPTY_FILE' });
  if (minBytes && size < minBytes) throw Object.assign(new Error('The downloaded file is too small to be valid media.'), { code: 'SMALL_FILE' });
  if (maxBytes && size > maxBytes) throw Object.assign(new Error('The downloaded file exceeds the configured size limit.'), { code: 'TOO_LARGE' });

  const detected = detectMedia(file);
  if (detected === 'unknown' || detected === 'empty') {
    throw Object.assign(new Error('The downloaded file is not a recognised audio/video file.'), { code: 'INVALID_MEDIA' });
  }
  const allowed = kind === 'audio' ? AUDIO_KINDS : kind === 'video' ? VIDEO_KINDS : kind === 'image' ? IMAGE_KINDS : new Set([...AUDIO_KINDS, ...VIDEO_KINDS, ...IMAGE_KINDS]);
  if (!allowed.has(detected)) {
    throw Object.assign(new Error(`Expected ${kind} media but received ${detected}.`), { code: 'WRONG_MEDIA_KIND' });
  }
  return { kind: detected, size, extension: detected === 'mov' ? 'mov' : detected };
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Remove entries older than maxAgeMs from a directory, keeping the directory itself. */
function pruneDirectory(dir, maxAgeMs) {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (Date.now() - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(full, { recursive: true, force: true });
          removed += 1;
        }
      } catch { /* ignore one unreadable entry */ }
    }
  } catch { /* missing directory is fine */ }
  return removed;
}

module.exports = {
  AUDIO_KINDS,
  IMAGE_KINDS,
  VIDEO_KINDS,
  createTempDir,
  detectMedia,
  fileSize,
  hashFile,
  pruneDirectory,
  removeTree,
  validateMedia,
};
