'use strict';

/*
 * Live QR viewer for local WhatsApp pairing.
 *
 * The bot writes the newest pairing QR to <bot>/data/qr.txt every ~20 seconds.
 * A screenshot or an old terminal capture is almost always expired by the time
 * it is scanned, which is the most common cause of "Couldn't link device".
 *
 * This tiny local server reads that file and re-renders the QR on every poll,
 * so the code on screen is always the current one. It binds to 127.0.0.1 only.
 *
 * Usage:
 *   node scripts/qr-live.js
 *   node scripts/qr-live.js --file "E:\path\to\data\qr.txt" --port 8090
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const CANDIDATES = [
  arg('file'),
  process.env.QR_FILE,
  path.join(__dirname, '..', 'data', 'qr.txt'),
  'E:\\opencode 2\\dobby-interactive\\data\\qr.txt',
].filter(Boolean);

function resolveQrFile() {
  for (const candidate of CANDIDATES) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return CANDIDATES[0];
}

let qrFile = resolveQrFile();
const PORT = Number(arg('port') || process.env.QR_PORT || 8090);

function readQr() {
  try {
    const text = fs.readFileSync(qrFile, 'utf8').trim();
    if (!text) return { ok: false, reason: 'QR file is empty' };
    const stat = fs.statSync(qrFile);
    return { ok: true, text, ageMs: Date.now() - stat.mtimeMs, updatedAt: stat.mtime };
  } catch (err) {
    return { ok: false, reason: err.code === 'ENOENT' ? 'No QR file yet — is the bot running?' : err.message };
  }
}

const app = express();

app.get('/qr.json', async (_req, res) => {
  const qr = readQr();
  if (!qr.ok) return res.json({ ok: false, reason: qr.reason, file: qrFile });
  try {
    const dataUrl = await QRCode.toDataURL(qr.text, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 640,
      color: { dark: '#000000', light: '#ffffff' },
    });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, dataUrl, ageMs: qr.ageMs, updatedAt: qr.updatedAt, file: qrFile });
  } catch (err) {
    res.status(500).json({ ok: false, reason: err.message });
  }
});

app.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live WhatsApp QR</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center;
         justify-content: center; gap: 14px; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
         background: #0b141a; color: #e9edef; }
  h1 { font-size: 20px; font-weight: 600; margin: 0; }
  .card { background: #fff; padding: 18px; border-radius: 18px; box-shadow: 0 12px 40px rgba(0,0,0,.45); }
  img { display: block; width: min(78vw, 420px); height: auto; image-rendering: pixelated; }
  .status { font-size: 14px; color: #8696a0; text-align: center; max-width: 420px; line-height: 1.5; }
  .status.ok { color: #00a884; }
  .status.warn { color: #f0b232; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: #00a884; margin-right: 6px;
         animation: pulse 1.6s infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .25; } }
  .steps { font-size: 13px; color: #8696a0; text-align: center; max-width: 440px; line-height: 1.6; }
  b { color: #e9edef; }
</style>
</head>
<body>
  <h1>Scan this QR now</h1>
  <div class="card"><img id="qr" alt="WhatsApp pairing QR" src=""></div>
  <div class="status" id="status"><span class="dot"></span>Loading live QR…</div>
  <div class="steps">
    On your phone: <b>WhatsApp → Linked devices → Link a device</b>.<br>
    This page refreshes automatically, so the code is always current.
  </div>
<script>
  const img = document.getElementById('qr');
  const statusEl = document.getElementById('status');
  let lastText = null;
  async function tick() {
    try {
      const r = await fetch('/qr.json', { cache: 'no-store' });
      const j = await r.json();
      if (!j.ok) {
        statusEl.className = 'status warn';
        statusEl.textContent = j.reason || 'Waiting for the bot…';
        img.style.opacity = '0.15';
        return;
      }
      img.style.opacity = '1';
      if (j.dataUrl !== lastText) { img.src = j.dataUrl; lastText = j.dataUrl; }
      const age = Math.round(j.ageMs / 1000);
      statusEl.className = 'status ' + (age <= 20 ? 'ok' : 'warn');
      statusEl.innerHTML = '<span class="dot"></span>Live · updated ' + age + 's ago' +
        (age > 25 ? ' — waiting for a fresh code…' : '');
    } catch (e) {
      statusEl.className = 'status warn';
      statusEl.textContent = 'Viewer lost connection to the bot.';
    }
  }
  tick();
  setInterval(tick, 1000);
</script>
</body>
</html>`);
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`[qr-live] Live QR page: http://127.0.0.1:${PORT}/`);
  console.log(`[qr-live] Reading: ${qrFile}`);
});
