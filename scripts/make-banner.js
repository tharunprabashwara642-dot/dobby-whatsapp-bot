'use strict';
/**
 * Build the dobby branding banner locally with ffmpeg.
 *
 * The banner is plain artwork (no personal data) so it can be committed and
 * sent to chat on the first .menu / .alive. Text is drawn by ffmpeg with a
 * system font, which keeps it perfectly crisp — an AI image generator tends to
 * garble wordmarks.
 *
 * Usage: node scripts/make-banner.js [outputPath]
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const WIDTH = 1200;
const HEIGHT = 630;
const FONT_BOLD = process.env.BANNER_FONT_BOLD || 'C\\:/Windows/Fonts/segoeuib.ttf';
const FONT_REGULAR = process.env.BANNER_FONT_REGULAR || 'C\\:/Windows/Fonts/segoeui.ttf';
const BRAND = process.env.BANNER_BRAND || 'dobby';
const TAGLINE = process.env.BANNER_TAGLINE || 'WhatsApp Assistant';
const CREDIT = process.env.BANNER_CREDIT || 'Built by Tharun Prabashwara';

function ffmpegBinary() {
  const explicit = process.env.FFMPEG_PATH;
  if (explicit && fs.existsSync(explicit)) return explicit;
  try {
    const bundled = require('ffmpeg-static');
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch { /* optional */ }
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

function main() {
  const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'assets', 'branding', 'dobby-banner.png'));
  fs.mkdirSync(path.dirname(output), { recursive: true });

  const drawText = (text, { font = FONT_REGULAR, size = 26, color = 'white', x = 138, y = 200 } = {}) => (
    `drawtext=fontfile='${font}':text='${text}':fontcolor=${color}:fontsize=${size}:x=${x}:y=${y}`
  );

  // `gradients` is a source filter, so it is the input and only the overlay
  // filters are applied with -vf.
  const source = `gradients=s=${WIDTH}x${HEIGHT}:c0=0x080f14:c1=0x0f3324:x0=0:y0=${HEIGHT}:x1=${WIDTH}:y1=0:type=linear:d=1`;

  const filter = [
    // Slight darkening keeps the wordmark readable on every phone.
    `drawbox=x=0:y=0:w=${WIDTH}:h=${HEIGHT}:color=black@0.22:t=fill`,
    // WhatsApp-green accent bar.
    `drawbox=x=84:y=188:w=8:h=268:color=0x25D366@1:t=fill`,
    drawText(BRAND, { font: FONT_BOLD, size: 148, color: 'white', x: 132, y: 170 }),
    drawText(TAGLINE, { size: 42, color: '0x25D366', x: 139, y: 352 }),
    drawText(CREDIT, { size: 26, color: '0x93a4ad', x: 139, y: 460 }),
    drawText('Simple  ·  Fast  ·  Reliable', { size: 23, color: '0x6b7c85', x: 139, y: 505 }),
  ].join(',');

  const ffmpeg = ffmpegBinary();
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', source,
    '-vf', filter,
    '-frames:v', '1',
    output,
  ];
  const result = spawnSync(ffmpeg, args, { encoding: 'utf8', timeout: 120000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || `ffmpeg exited with ${result.status}`).trim());
  const bytes = fs.statSync(output).size;
  console.log(`banner written: ${output} (${Math.round(bytes / 1024)} KB)`);
}

main();
