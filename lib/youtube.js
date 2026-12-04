'use strict';
/**
 * YouTube downloader core.
 *
 * Design goals (see docs/YOUTUBE-DOWNLOADER.md):
 *   - no embedded cookies, no hard-coded PO token and no personal YouTube session;
 *   - use yt-dlp's supported unauthenticated extraction;
 *   - keep yt-dlp reasonably fresh without updating on every request;
 *   - bounded concurrency, retries with exponential backoff + jitter, timeouts;
 *   - validate the produced file before it is sent to WhatsApp;
 *   - remove the temporary directory on success and on failure.
 *
 * yt-dlp is an external process. It is not a sandbox: a URL passed to it is
 * restricted to an allowlist of public media hosts before it is executed.
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ConcurrencyLimiter, computeDelay, sleep, withRetry } = require('./backoff');
const { assertPublicUrl } = require('./security');
const { createTempDir, detectMedia, fileSize, removeTree, validateMedia } = require('./tempFiles');

const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);
const DEFAULT_MAX_BYTES = Math.max(10 * 1024 * 1024, Math.min(Number(process.env.MAX_DOWNLOAD_BYTES || 1900000000), 1900000000));
const DOWNLOAD_TIMEOUT_MS = Math.max(30000, Number(process.env.DOWNLOAD_TIMEOUT_MS || 600000));
const METADATA_TIMEOUT_MS = Math.max(15000, Number(process.env.YTDLP_METADATA_TIMEOUT_MS || 90000));
const MAX_CONCURRENT = Math.max(1, Math.min(4, Number(process.env.DOWNLOAD_MAX_CONCURRENT || 2)));
const COOLDOWN_MS = Math.max(60000, Number(process.env.YTDLP_COOLDOWN_MS || 10 * 60 * 1000));
const limiter = new ConcurrencyLimiter(MAX_CONCURRENT);
let blockedUntil = 0;

const YTDLP_JS_RUNTIME = process.env.YTDLP_JS_RUNTIME === undefined ? 'node' : String(process.env.YTDLP_JS_RUNTIME || '');
const YTDLP_NODE_PATH = process.env.YTDLP_NODE_PATH || process.execPath;
const AUTO_UPDATE = String(process.env.YTDLP_AUTO_UPDATE || 'true').toLowerCase() !== 'false';
const UPDATE_INTERVAL_MS = Math.max(60 * 60 * 1000, Number(process.env.YTDLP_UPDATE_INTERVAL_MS || 24 * 60 * 60 * 1000));
const FALLBACK_CLIENTS = String(process.env.YTDLP_CLIENTS || 'default,tv,web_safari,web')
  .split(',').map(value => value.trim()).filter(Boolean);

function resolveYtDlpBinary() {
  if (process.env.YTDLP_BIN) return process.env.YTDLP_BIN;
  try {
    const constants = require('yt-dlp-exec/src/constants');
    if (constants?.YOUTUBE_DL_PATH && fs.existsSync(constants.YOUTUBE_DL_PATH)) return constants.YOUTUBE_DL_PATH;
  } catch { /* package optional */ }
  const local = path.join(__dirname, '..', 'node_modules', 'yt-dlp-exec', 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  if (fs.existsSync(local)) return local;
  return 'yt-dlp';
}

function resolveFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    const bundled = require('ffmpeg-static');
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch { /* optional */ }
  return '';
}

const YTDLP = resolveYtDlpBinary();
const FFMPEG = resolveFfmpeg();

/* ── parsing and validation ────────────────────────────────────────────────── */

function extractYouTubeId(raw) {
  const value = String(raw || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { return ''; }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!YOUTUBE_HOSTS.has(host) && !YOUTUBE_HOSTS.has(`www.${host}`)) return '';
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0] || '';
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
  }
  if (url.pathname === '/watch') {
    const id = url.searchParams.get('v') || '';
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
  }
  const match = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
  return match ? match[1] : '';
}

/**
 * Turn a chat argument into a yt-dlp target.
 * A YouTube URL/ID becomes a canonical watch URL; plain text becomes a search.
 */
function parseYouTubeTarget(input) {
  const raw = String(input || '').trim();
  if (!raw) throw Object.assign(new Error('Give a song/video name or a YouTube URL.'), { code: 'EMPTY' });
  if (/^https?:\/\//i.test(raw)) {
    const id = extractYouTubeId(raw);
    if (!id) throw Object.assign(new Error('Only public YouTube links are supported for this command.'), { code: 'NOT_YOUTUBE' });
    return { kind: 'video', id, url: `https://www.youtube.com/watch?v=${id}`, query: '' };
  }
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) {
    return { kind: 'video', id: raw, url: `https://www.youtube.com/watch?v=${raw}`, query: '' };
  }
  return { kind: 'search', id: '', url: `ytsearch1:${raw}`, query: raw };
}

/** Generic media URL validation for .fbvideo/.ttvideo/.download. */
async function validateMediaUrl(raw, allowedHosts) {
  const url = await assertPublicUrl(raw, { allowedHosts });
  return url.toString();
}

/* ── yt-dlp process handling ───────────────────────────────────────────────── */

function killTree(child) {
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* already gone */ }
}

// `--dump-single-json` output is not small: a single fully-extracted YouTube
// video is routinely 600 KB+ (688 KB measured) because it embeds thumbnails,
// formats and automatic captions. The previous 400 KB cap sliced the JSON in
// half, so JSON.parse always failed with "malformed JSON metadata".
// Keep a generous cap; if it is ever exceeded, fail loudly instead of parsing
// truncated bytes and blaming the extractor.
const MAX_STDOUT_CHARS = Math.max(1024 * 1024, Number(process.env.YTDLP_MAX_STDOUT_BYTES || 32 * 1024 * 1024));
const STDERR_KEEP_CHARS = 64 * 1024; // only the tail matters for error messages

function runProcess(bin, args, { timeoutMs = METADATA_TIMEOUT_MS, maxStdout = MAX_STDOUT_CHARS } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish(Object.assign(new Error('yt-dlp timed out.'), { code: 'TIMEOUT' }));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (settled) return;
      stdout += chunk;
      if (stdout.length > maxStdout) {
        // Never parse a partial document: kill the child and report the real cause.
        killTree(child);
        finish(Object.assign(
          new Error(`yt-dlp produced more than ${Math.round(maxStdout / (1024 * 1024))} MB of output.`),
          { code: 'OUTPUT_TOO_LARGE' },
        ));
      }
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      if (stderr.length > STDERR_KEEP_CHARS) stderr = stderr.slice(-STDERR_KEEP_CHARS);
    });
    child.on('error', err => finish(Object.assign(new Error(/ENOENT/.test(err.message) ? 'yt-dlp is not installed or not executable.' : `Could not start yt-dlp: ${err.message}`), { code: /ENOENT/.test(err.message) ? 'YTDLP_MISSING' : 'SPAWN' })));
    child.on('close', code => {
      if (code === 0) return finish(null, { stdout, stderr });
      const error = Object.assign(new Error(stderr.trim() || `yt-dlp exited with code ${code}.`), { code: 'YTDLP', exitCode: code, stdout, stderr });
      finish(error);
    });
  });
}

/**
 * Extract the JSON document that begins at `start`, ignoring brackets that
 * appear inside strings. Returns null when that document is never closed
 * (e.g. the process was killed mid-write).
 */
function extractBalancedJsonAt(source, start) {
  const open = source[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

function parseJsonLoose(text) {
  const source = String(text || '').replace(/^\uFEFF/, '').trim();

  // Fast path: the whole output is valid JSON.
  try { return JSON.parse(source); } catch { /* fall through to extraction */ }

  // yt-dlp prints one JSON document, sometimes preceded by log lines such as
  // "[download] 100%". A document always starts at the beginning of a line, so
  // only those positions are candidates (this also stops a nested fragment of a
  // truncated document from being mistaken for the real thing).
  let examined = 0;
  let sawUnbalanced = false;
  let lineStart = 0;
  for (let i = 0; i <= source.length && examined < 1000; i += 1) {
    if (i < source.length && source[i] !== '\n') continue;
    let start = lineStart;
    while (start < source.length && /\s/.test(source[start])) start += 1;
    lineStart = i + 1;
    const ch = source[start];
    if (ch !== '{' && ch !== '[') continue;
    examined += 1;
    const candidate = extractBalancedJsonAt(source, start);
    if (!candidate) { sawUnbalanced = true; continue; }
    try { return JSON.parse(candidate); } catch { /* keep scanning */ }
  }

  if (examined === 0) {
    throw Object.assign(new Error('yt-dlp returned no JSON metadata.'), { code: 'BAD_JSON' });
  }
  if (sawUnbalanced) {
    throw Object.assign(new Error(`yt-dlp returned incomplete JSON metadata (${source.length} characters, no closing bracket).`), { code: 'BAD_JSON' });
  }
  throw Object.assign(new Error('yt-dlp returned malformed JSON metadata.'), { code: 'BAD_JSON' });
}

function jsRuntimeArgs() {
  if (!YTDLP_JS_RUNTIME) return [];
  return ['--js-runtimes', YTDLP_JS_RUNTIME === 'node' && YTDLP_NODE_PATH ? `node:${YTDLP_NODE_PATH}` : YTDLP_JS_RUNTIME];
}

function baseArgs() {
  const args = ['--no-warnings', '--no-playlist', '--socket-timeout', '20', '--retries', '3', '--fragment-retries', '3'];
  if (FFMPEG) args.push('--ffmpeg-location', FFMPEG);
  args.push(...jsRuntimeArgs());
  return args;
}

/** Build the argv for a metadata call. Exported for tests. */
function buildMetadataArgs(target) {
  return [...baseArgs(), '--dump-single-json', target];
}

/** Build the argv for a download. Exported for tests. */
function buildDownloadArgs(target, { mode = 'video', maxHeight = 720, maxBytes = DEFAULT_MAX_BYTES, outputTemplate } = {}) {
  const args = [...baseArgs(), '--newline', '--no-part', '--max-filesize', String(maxBytes)];
  if (mode === 'audio') {
    args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
  } else {
    const height = Math.max(144, Math.min(4320, Number(maxHeight) || 720));
    args.push(
      '-f',
      `bv*[ext=mp4][height<=${height}][vcodec!=none]+ba[ext=m4a]/b[ext=mp4][height<=${height}]/bv*[height<=${height}][vcodec!=none]+ba/b[height<=${height}]/b`,
      '--merge-output-format', 'mp4',
    );
  }
  if (outputTemplate) args.push('-o', outputTemplate, '--print', 'after_move:filepath');
  args.push(target);
  return args;
}

function rateLimitError() {
  const minutes = Math.max(1, Math.ceil((blockedUntil - Date.now()) / 60000));
  return Object.assign(new Error(`YouTube is rate-limiting this host. Try again in about ${minutes} minute(s).`), { code: 'RATE_LIMIT', retryable: false });
}

function noteRateLimit(message) {
  if (/HTTP 429|Too Many Requests|rate.?limit/i.test(String(message || ''))) {
    blockedUntil = Date.now() + COOLDOWN_MS;
    return true;
  }
  return false;
}

/**
 * Run yt-dlp with client fallback. Cookies and PO tokens are deliberately not
 * passed: YouTube's own public extraction is the supported path.
 */
async function runYtDlp(args, { timeoutMs = METADATA_TIMEOUT_MS, clients = FALLBACK_CLIENTS } = {}) {
  if (Date.now() < blockedUntil) throw rateLimitError();
  let firstError;
  for (const client of clients) {
    const clientArgs = [];
    if (client && client !== 'default') clientArgs.push('--extractor-args', `youtube:player_client=${client}`);
    try {
      return await runProcess(YTDLP, [...clientArgs, ...args], { timeoutMs });
    } catch (err) {
      if (noteRateLimit(err.message)) throw Object.assign(err, { code: 'RATE_LIMIT', retryable: false });
      if (!firstError) firstError = err;
      if (!/Sign in to confirm|not a bot|Requested format is not available|nsig|n challenge|HTTP Error 403|Precondition check failed|player response|Unable to extract/i.test(err.message)) throw err;
    }
  }
  throw firstError || Object.assign(new Error('All YouTube player clients failed.'), { code: 'EXTRACTOR' });
}

async function maybeUpdateYtDlp() {
  if (!AUTO_UPDATE) return { updated: false, reason: 'disabled' };
  const stateFile = path.join(process.env.STORAGE_DIR || path.join(__dirname, '..'), 'data', 'ytdlp-update.json');
  try {
    const previous = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (previous?.at && Date.now() - Number(previous.at) < UPDATE_INTERVAL_MS) return { updated: false, reason: 'recent' };
  } catch { /* first run */ }
  try {
    const result = await runProcess(YTDLP, ['-U'], { timeoutMs: 90000 });
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ at: Date.now(), ok: true }), { mode: 0o600 });
    return { updated: /Updated|up to date/i.test(`${result.stdout}${result.stderr}`), reason: 'checked' };
  } catch (err) {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ at: Date.now(), ok: false, error: String(err.message).slice(0, 200) }), { mode: 0o600 });
    } catch { /* best effort */ }
    return { updated: false, reason: 'failed', error: String(err.message).slice(0, 200) };
  }
}

/* ── metadata ──────────────────────────────────────────────────────────────── */

async function getMetadata(target) {
  const { stdout } = await runYtDlp(buildMetadataArgs(target), { timeoutMs: METADATA_TIMEOUT_MS });
  const data = parseJsonLoose(stdout);
  const entry = Array.isArray(data?.entries) ? data.entries.find(Boolean) : data;
  if (!entry) throw Object.assign(new Error('No video metadata was returned.'), { code: 'NOT_FOUND' });
  return entry;
}

async function searchYouTube(query, limit = 5) {
  const count = Math.max(1, Math.min(10, Number(limit) || 5));
  const target = `ytsearch${count}:${String(query || '').trim()}`;
  if (!String(query || '').trim()) throw Object.assign(new Error('Give a search term.'), { code: 'EMPTY' });
  const { stdout } = await runYtDlp([...baseArgs(), '--flat-playlist', '--dump-single-json', target], { timeoutMs: METADATA_TIMEOUT_MS });
  const data = parseJsonLoose(stdout);
  return (data?.entries || []).filter(Boolean).slice(0, count).map(entry => ({
    id: entry.id || '',
    title: entry.title || 'Untitled',
    duration: Number(entry.duration) || 0,
    uploader: entry.uploader || entry.channel || '',
    url: entry.id ? `https://www.youtube.com/watch?v=${entry.id}` : (entry.url || ''),
  }));
}

/* ── download ──────────────────────────────────────────────────────────────── */

function pickProducedFile(dir, printed) {
  if (printed) {
    const candidate = path.resolve(String(printed).trim().split(/\r?\n/).filter(Boolean).pop() || '');
    if (candidate.startsWith(path.resolve(dir) + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  const files = fs.readdirSync(dir)
    .map(name => path.join(dir, name))
    .filter(file => { try { return fs.statSync(file).isFile() && !/\.(part|ytdl|temp)$/i.test(file); } catch { return false; } })
    .sort((a, b) => fileSize(b) - fileSize(a));
  return files[0] || '';
}

/**
 * Download audio or video. The returned object owns a temp directory; call
 * `cleanup()` in a finally block.
 */
async function download(target, options = {}) {
  const {
    mode = 'video',
    maxHeight = 720,
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
    signal,
    metadata = null,
  } = options;

  return limiter.run(async () => {
    const dir = createTempDir('dobby-yt-');
    const cleanup = () => removeTree(dir);
    try {
      const info = metadata || await getMetadata(target);
      const outputTemplate = path.join(dir, '%(title).120B.%(ext)s');
      const args = buildDownloadArgs(target, { mode, maxHeight, maxBytes, outputTemplate });

      const result = await withRetry(
        () => runYtDlp(args, { timeoutMs }),
        {
          retries: 2,
          baseMs: 1200,
          capMs: 20000,
          signal,
          onRetry: (err, attempt, delay) => {
            console.warn(`[youtube] retry ${attempt} in ${delay}ms: ${String(err.message).split('\n')[0].slice(0, 160)}`);
          },
        },
      );

      const printed = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      const file = pickProducedFile(dir, printed);
      if (!file) throw Object.assign(new Error('yt-dlp reported success but produced no file.'), { code: 'NO_FILE' });

      const validated = validateMedia(file, {
        kind: mode === 'audio' ? 'audio' : 'video',
        maxBytes,
        minBytes: 1024,
      });

      return {
        file,
        dir,
        cleanup,
        title: String(info.title || path.basename(file, path.extname(file)) || 'media').slice(0, 160),
        duration: Number(info.duration) || 0,
        uploader: String(info.uploader || info.channel || ''),
        ext: validated.extension,
        mediaKind: validated.kind,
        bytes: validated.size,
        metadata: info,
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  });
}

/* ── errors ────────────────────────────────────────────────────────────────── */

function classifyError(error) {
  const message = String(error?.message || error || '');
  if (error?.code === 'RATE_LIMIT' || /HTTP 429|Too Many Requests|rate.?limit/i.test(message)) {
    return { code: 'RATE_LIMIT', message: 'YouTube is temporarily rate-limiting this server. Please try again later.' };
  }
  if (/Sign in to confirm|not a bot|confirm you.?re not a bot/i.test(message)) {
    return { code: 'BOT_CHECK', message: 'YouTube refused the anonymous extraction request. No cookies or tokens are used by this bot; try again later or update yt-dlp.' };
  }
  if (/Private video|members-only|Join this channel|login required|Sign in/i.test(message)) {
    return { code: 'PRIVATE', message: 'This video is private, members-only or requires a signed-in account. It cannot be downloaded.' };
  }
  if (/age.?restricted|confirm your age/i.test(message)) {
    return { code: 'AGE', message: 'This video is age-restricted and cannot be downloaded without an account.' };
  }
  if (/not available in your country|geo.?restrict|blocked it in your country/i.test(message)) {
    return { code: 'GEO', message: 'This video is not available in the server’s region.' };
  }
  if (/copyright|has been removed|Video unavailable|This video is unavailable/i.test(message)) {
    return { code: 'UNAVAILABLE', message: 'This video is unavailable or has been removed.' };
  }
  if (/live event|is live|premieres/i.test(message)) {
    return { code: 'LIVE', message: 'Live streams and premieres cannot be downloaded reliably.' };
  }
  if (error?.code === 'OUTPUT_TOO_LARGE' || /produced more than .* of output/i.test(message)) {
    return { code: 'TOO_LARGE', message: 'The extractor returned an unexpectedly large response. Please try a different link.' };
  }
  if (error?.code === 'BAD_JSON' || /JSON metadata/i.test(message)) {
    return { code: 'EXTRACTOR', message: 'The extractor returned unreadable data. Please try again; if it keeps failing, update yt-dlp.' };
  }
  if (/max-filesize|larger than|File is larger|TOO_LARGE/i.test(message)) {
    return { code: 'TOO_LARGE', message: 'The media is larger than the configured WhatsApp limit.' };
  }
  if (/timed? ?out|TIMEOUT/i.test(message)) {
    return { code: 'TIMEOUT', message: 'The download timed out. Please try again or choose a shorter video.' };
  }
  if (/Requested format is not available|nsig|n challenge|player response|Unable to extract/i.test(message)) {
    return { code: 'FORMAT', message: 'YouTube changed its format or challenge data. The extractor needs an update.' };
  }
  if (/yt-dlp is not installed|ENOENT|YTDLP_MISSING/i.test(message)) {
    return { code: 'YTDLP_MISSING', message: 'The downloader is not installed on the server.' };
  }
  if (/network|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|HTTP 5\d\d/i.test(message)) {
    return { code: 'NETWORK', message: 'A network error interrupted the download. Please try again.' };
  }
  return { code: 'UNKNOWN', message: 'The download failed.' };
}

/* ── diagnostics (token-protected HTTP endpoint) ───────────────────────────── */

async function probeYouTube(videoId) {
  const started = Date.now();
  try {
    const target = /^https?:\/\//i.test(String(videoId)) ? String(videoId) : `https://www.youtube.com/watch?v=${String(videoId || 'dQw4w9WgXcQ')}`;
    const data = await getMetadata(target);
    const formats = (data.formats || []).filter(format => format.url || format.fragments);
    return {
      ok: true,
      title: data.title,
      duration: data.duration,
      formats: formats.length,
      sample: formats.slice(-3).map(format => `${format.format_id}:${format.ext}${format.height ? `@${format.height}` : ''}`),
      ms: Date.now() - started,
    };
  } catch (err) {
    return { ok: false, error: classifyError(err), ms: Date.now() - started };
  }
}

async function probeDownload(videoId) {
  const target = `https://www.youtube.com/watch?v=${String(videoId || 'dQw4w9WgXcQ')}`;
  let result;
  try {
    result = await download(target, { mode: 'audio', maxBytes: 50 * 1024 * 1024, timeoutMs: 180000 });
    return { ok: true, files: [{ name: path.basename(result.file), mb: +(result.bytes / 1e6).toFixed(2) }] };
  } catch (err) {
    return { ok: false, error: classifyError(err) };
  } finally {
    result?.cleanup?.();
  }
}

async function probeRaw(videoId) {
  const target = `https://www.youtube.com/watch?v=${String(videoId || 'dQw4w9WgXcQ')}`;
  try {
    const result = await runProcess(YTDLP, ['-v', '-F', ...baseArgs(), target], { timeoutMs: 150000 });
    const interesting = String(result.stderr || '').split('\n')
      .filter(line => /js runtimes|JS Challenge|ERROR|WARNING|node|player client/i.test(line))
      .slice(0, 14).map(line => line.slice(0, 220)).join('\n');
    return { ok: true, interesting, formats: String(result.stdout || '').split('\n').filter(line => /^\d+\s/.test(line)).length };
  } catch (err) {
    return { ok: false, error: classifyError(err), interesting: String(err.stderr || '').slice(-1200) };
  }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DOWNLOAD_TIMEOUT_MS,
  MAX_CONCURRENT,
  YOUTUBE_HOSTS,
  baseArgs,
  buildDownloadArgs,
  buildMetadataArgs,
  classifyError,
  computeDelay,
  download,
  extractYouTubeId,
  getMetadata,
  limiter,
  maybeUpdateYtDlp,
  parseJsonLoose,
  parseYouTubeTarget,
  probeDownload,
  probeRaw,
  probeYouTube,
  resolveYtDlpBinary,
  runYtDlp,
  searchYouTube,
  validateMediaUrl,
  __internals: { detectMedia, fileSize, sleep },
};
