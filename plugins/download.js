'use strict';
/**
 * Media download commands.
 *
 * The extraction and retry logic lives in lib/youtube.js. This file only:
 *   - validates the command-specific URL allowlist,
 *   - converts the result to a WhatsApp-friendly container when necessary,
 *   - sends the finished file and removes the temporary directory.
 *
 * There are no embedded cookies, no PO token and no progress-message spam.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { cmd } = require('../command');
const youtube = require('../lib/youtube');
const { detectMedia, fileSize } = require('../lib/tempFiles');
const { sanitizeFileName } = require('../lib/security');

const MAX_BYTES = youtube.DEFAULT_MAX_BYTES;
// WhatsApp silently drops very large inline videos, so inline sending is capped
// well below the document limit. Anything bigger is shrunk or sent as a file.
const WA_VIDEO_LIMIT = Math.max(10 * 1024 * 1024, Number(process.env.WA_VIDEO_LIMIT_BYTES || 60 * 1024 * 1024));
const FFMPEG = process.env.FFMPEG_PATH || (() => { try { return require('ffmpeg-static'); } catch { return ''; } })() || 'ffmpeg';
const FFMPEG_TIMEOUT = Math.max(60000, Number(process.env.FFMPEG_TIMEOUT_MS || 1800000));
const QUALITIES = new Set([144, 240, 360, 480, 720, 1080]);
const LIMIT_LABEL = `${(MAX_BYTES / (1024 ** 3)).toFixed(2)} GiB`;

const PLATFORM_HOSTS = {
  facebook: ['facebook.com', 'fb.watch', 'fb.com', 'm.facebook.com'],
  tiktok: ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'],
  generic: String(process.env.DOWNLOAD_ALLOWED_HOSTS || [
    'youtube.com', 'youtu.be', 'facebook.com', 'fb.watch', 'tiktok.com', 'instagram.com',
    'twitter.com', 'x.com', 'vimeo.com', 'dailymotion.com', 'soundcloud.com',
  ].join(','))
    .split(',').map(value => value.trim()).filter(Boolean),
};

function runFfmpeg(args, timeoutMs = FFMPEG_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-y', ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    child.stderr.on('data', chunk => { stderr += chunk.toString(); if (stderr.length > 200000) stderr = stderr.slice(-200000); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(new Error('ffmpeg timed out.'));
    }, timeoutMs);
    child.on('error', err => done(new Error(`Could not start ffmpeg: ${err.message}`)));
    child.on('close', code => code === 0 ? done(null, stderr) : done(new Error(`ffmpeg exited with code ${code}.`)));
  });
}

async function probeCodecs(file) {
  const info = await new Promise(resolve => {
    const child = spawn(FFMPEG, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let text = '';
    child.stderr.on('data', chunk => { text += chunk.toString(); });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(text));
  });
  return {
    video: (info.match(/Video: ([a-z0-9_]+)/i) || [])[1] || '',
    audio: (info.match(/Audio: ([a-z0-9_]+)/i) || [])[1] || '',
  };
}

async function makePlayableMp4(src, dir, codecs) {
  const out = path.join(dir, 'playable.mp4');
  const isMp4 = path.extname(src).toLowerCase() === '.mp4';
  if (isMp4 && codecs.video === 'h264' && (!codecs.audio || codecs.audio === 'aac')) {
    await runFfmpeg(['-i', src, '-c', 'copy', '-movflags', '+faststart', out]);
  } else {
    const large = fileSize(src) > 150 * 1024 * 1024;
    await runFfmpeg([
      '-i', src, '-c:v', 'libx264', '-preset', large ? 'ultrafast' : 'veryfast',
      '-crf', large ? '28' : '26', '-pix_fmt', 'yuv420p',
      '-vf', "scale='min(1280,iw)':-2", '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart', out,
    ]);
  }
  return out;
}

async function shrinkToFit(src, dir) {
  const out = path.join(dir, 'small.mp4');
  await runFfmpeg([
    '-i', src, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
    '-pix_fmt', 'yuv420p', '-vf', "scale=-2:'min(360,ih)'",
    '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out,
  ]);
  return out;
}

async function makeThumb(src, dir) {
  try {
    const out = path.join(dir, 'thumb.jpg');
    await runFfmpeg(['-ss', '1', '-i', src, '-frames:v', '1', '-vf', 'scale=320:-2', out], 30000)
      .catch(() => runFfmpeg(['-i', src, '-frames:v', '1', '-vf', 'scale=320:-2', out], 30000));
    return fs.readFileSync(out);
  } catch { return undefined; }
}

function captionFor(title, bytes, extra = '') {
  return `✅ *${title}*\n📦 ${(bytes / (1024 * 1024)).toFixed(1)} MB${extra ? `\n${extra}` : ''}`;
}

async function sendAsDocument(sock, c, file, title, ext, mime) {
  const size = fileSize(file);
  if (size > MAX_BYTES) throw Object.assign(new Error(`File exceeds the configured limit ${LIMIT_LABEL}.`), { code: 'TOO_LARGE' });
  await sock.sendMessage(c.from, {
    document: { url: file },
    mimetype: mime,
    fileName: sanitizeFileName(`${title}.${ext}`, `download.${ext}`),
    caption: captionFor(title, size),
  }, { quoted: c.quoted });
}

async function sendAsAudio(sock, c, file, title) {
  const size = fileSize(file);
  if (size > 100 * 1024 * 1024) return sendAsDocument(sock, c, file, title, 'mp3', 'audio/mpeg');
  await sock.sendMessage(c.from, {
    audio: { url: file },
    mimetype: 'audio/mpeg',
    fileName: sanitizeFileName(`${title}.mp3`, 'song.mp3'),
  }, { quoted: c.quoted });
  await sock.sendMessage(c.from, { text: captionFor(title, size) }, { quoted: c.quoted }).catch(() => {});
}

async function sendAsVideo(sock, c, file, title, thumb, qualityLabel) {
  const size = fileSize(file);
  const base = {
    mimetype: 'video/mp4',
    fileName: sanitizeFileName(`${title}.mp4`, 'video.mp4'),
    caption: captionFor(title, size, qualityLabel || ''),
    gifPlayback: false,
    ...(thumb ? { jpegThumbnail: thumb } : {}),
  };
  const attempts = [
    () => ({ video: { url: file } }),
    () => ({ video: { stream: fs.createReadStream(file) } }),
    () => ({ video: fs.readFileSync(file) }),
  ];
  let lastError;
  for (const make of attempts) {
    try { return await sock.sendMessage(c.from, { ...make(), ...base }, { quoted: c.quoted }); }
    catch (err) { lastError = err; }
  }
  throw lastError || new Error('Could not send the video.');
}

function parseQualityPrefix(text) {
  const match = String(text || '').trim().match(/^(\d{3,4})p?\s+(.+)$/s);
  if (!match) return { quality: 0, text: String(text || '').trim() };
  const quality = Number(match[1]);
  return QUALITIES.has(quality) ? { quality, text: match[2].trim() } : { quality: 0, text: String(text || '').trim() };
}

async function resolveTarget(c, mode) {
  const raw = String(c.q || '').trim();
  if (!raw) throw Object.assign(new Error('Give a name or a link.'), { code: 'EMPTY' });
  if (mode.kind === 'youtube') return youtube.parseYouTubeTarget(raw);
  if (mode.kind === 'platform') {
    if (!/^https?:\/\//i.test(raw)) throw Object.assign(new Error('This command requires a direct public video link.'), { code: 'BAD_URL' });
    const url = await youtube.validateMediaUrl(raw, mode.hosts);
    return { kind: 'url', url, query: '' };
  }
  if (/^https?:\/\//i.test(raw)) {
    const url = await youtube.validateMediaUrl(raw, PLATFORM_HOSTS.generic);
    return { kind: 'url', url, query: '' };
  }
  return youtube.parseYouTubeTarget(raw);
}

async function downloadCommand(sock, _mek, _msg, c, mode) {
  let temp;
  try {
    const parsed = parseQualityPrefix(c.q);
    if (!parsed.text) throw Object.assign(new Error('Give a name or a link.'), { code: 'EMPTY' });
    c = { ...c, q: parsed.text };
    const target = await resolveTarget(c, mode);
    const height = parsed.quality || mode.height || 720;

    const result = await youtube.download(target.url, {
      mode: mode.audio ? 'audio' : 'video',
      maxHeight: height,
      maxBytes: MAX_BYTES,
    });
    temp = result;

    if (mode.audio) {
      let file = result.file;
      if (detectMedia(file) !== 'mp3') {
        const out = path.join(result.dir, 'audio.mp3');
        await runFfmpeg(['-i', file, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', out]);
        file = out;
      }
      return await sendAsAudio(sock, c, file, result.title);
    }

    const codecs = await probeCodecs(result.file);
    if (!codecs.video) throw Object.assign(new Error('This link contains audio only; no video stream was found.'), { code: 'AUDIO_ONLY' });
    let playable = await makePlayableMp4(result.file, result.dir, codecs);
    let label = parsed.quality ? `${parsed.quality}p` : '';
    if (fileSize(playable) > WA_VIDEO_LIMIT) {
      playable = await shrinkToFit(playable, result.dir);
      label = '360p';
    }
    if (fileSize(playable) <= WA_VIDEO_LIMIT) {
      const thumb = await makeThumb(playable, result.dir);
      try {
        await sendAsVideo(sock, c, playable, result.title, thumb, label);
      } catch (err) {
        // Some clients reject a video even under the size cap (codec/container
        // quirks). Fall back to a document rather than reporting a failure.
        console.warn(`[${mode.command}] inline video failed, sending document: ${String(err?.message || err).slice(0, 160)}`);
        await sendAsDocument(sock, c, playable, result.title, 'mp4', 'video/mp4');
      }
    } else {
      await sendAsDocument(sock, c, playable, result.title, 'mp4', 'video/mp4');
    }
  } catch (err) {
    const classified = youtube.classifyError(err);
    console.error(`[${mode.command}] ${classified.code}: ${String(err?.message || err).slice(0, 300)}`);
    await c.reply(`❌ ${classified.message}`).catch(() => {});
  } finally {
    temp?.cleanup?.();
  }
}

/* ── commands ──────────────────────────────────────────────────────────────── */

cmd({ pattern: 'ytsearch', alias: ['musicsearch', 'videosearch'], desc: 'Search YouTube metadata without downloading', category: 'download' }, async (_s, _m, _msg, c) => {
  if (!c.q) return c.reply(`🔎 Usage: ${c.prefix}ytsearch song or video name`);
  try {
    const entries = await youtube.searchYouTube(c.q, 5);
    if (!entries.length) return c.reply('No results found.');
    return c.reply([
      '╭─〔 🔎 *YouTube Search* 〕',
      ...entries.map((entry, index) => `│ ${index + 1}. *${entry.title}*\n│ ${entry.url}`),
      '╰────────────────',
      '',
      `🎵 Audio: ${c.prefix}song name`,
      `🎬 Video: ${c.prefix}video name`,
    ].join('\n'));
  } catch (err) {
    const classified = youtube.classifyError(err);
    console.error('[ytsearch]', classified.code, String(err?.message || err).slice(0, 200));
    return c.reply(`❌ ${classified.message}`);
  }
});

cmd({ pattern: 'song', alias: ['ytmp3', 'mp3', 'music'], desc: 'Download public audio as MP3 by name or YouTube URL', category: 'download' },
  async (s, m, msg, c) => downloadCommand(s, m, msg, c, { command: 'song', audio: true, kind: 'youtube' }));

cmd({ pattern: 'video', alias: ['ytvideo', 'ytmp4', 'mp4'], desc: 'Download a public YouTube video as MP4 by name or URL', category: 'download' },
  async (s, m, msg, c) => downloadCommand(s, m, msg, c, { command: 'video', height: 720, kind: 'youtube' }));

cmd({ pattern: 'fbvideo', alias: ['facebook'], desc: 'Download a public Facebook video', category: 'download' },
  async (s, m, msg, c) => downloadCommand(s, m, msg, c, { command: 'fbvideo', height: 720, kind: 'platform', hosts: PLATFORM_HOSTS.facebook }));

cmd({ pattern: 'ttvideo', alias: ['tiktok'], desc: 'Download a public TikTok video', category: 'download' },
  async (s, m, msg, c) => downloadCommand(s, m, msg, c, { command: 'ttvideo', height: 720, kind: 'platform', hosts: PLATFORM_HOSTS.tiktok }));

cmd({ pattern: 'download', alias: ['media'], desc: 'Download a supported public video by name or URL', category: 'download' },
  async (s, m, msg, c) => downloadCommand(s, m, msg, c, { command: 'download', height: 720, kind: 'generic' }));

module.exports = {
  probeYouTube: youtube.probeYouTube,
  probeRaw: youtube.probeRaw,
  probeDownload: youtube.probeDownload,
  runYtDlp: youtube.runYtDlp,
  __internals: {
    parseQualityPrefix,
    resolveTarget,
    platformHosts: PLATFORM_HOSTS,
    maxBytes: MAX_BYTES,
  },
};
