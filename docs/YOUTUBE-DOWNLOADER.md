# YouTube downloader

This document describes the downloader that replaced the old cookie/PO-token
pipeline. It is intentionally honest about what it can and cannot do.

## Why the old pipeline was removed

The previous code embedded a base64 YouTube cookie jar (`EMBEDDED_COOKIES_B64`)
and expected a PO-token provider (`bgutil-ytdlp-pot-provider`) to be running.

That design had three problems:

1. **It was a credential leak.** A cookie jar is a live YouTube session. Putting
   it in source code (and therefore in Git history, forks and backups) exposes
   the account to anyone who can read the repository.
2. **It rotted.** Cookies and PO tokens expire, so downloads failed until the
   owner manually replaced them. That is exactly the "manual token" maintenance
   the owner asked to remove.
3. **It was not a supported path.** A logged-in session can receive a
   SABR-only format list, which makes downloads less reliable, not more.

The new pipeline is unauthenticated: it uses yt-dlp's public extraction with no
cookies, no PO token and no personal Google account.

## Architecture

| File | Responsibility |
| --- | --- |
| `lib/youtube.js` | Process runner, client fallback, rate-limit cooldown, throttled self-update, retries, concurrency limit, metadata, download, error classification, diagnostics. |
| `plugins/download.js` | Command layer: URL allowlists, ffmpeg conversion, WhatsApp delivery, temp cleanup. |
| `lib/backoff.js` | Exponential backoff + jitter and a concurrency limiter. |
| `lib/tempFiles.js` | Unique temp directory, magic-byte media detection, size validation, cleanup. |
| `lib/security.js` | URL/SSRF validation and filename/path sanitisation. |

### Target parsing

* A YouTube URL or an 11-character video ID becomes a canonical
  `https://www.youtube.com/watch?v=<id>` URL.
* Any other text becomes `ytsearch1:<text>` and yt-dlp resolves the first hit.
* `.fbvideo`, `.ttvideo` and `.download` require a direct URL and validate the
  host against an allowlist (`facebook.com`, `fb.watch`, `tiktok.com`, …) before
  yt-dlp is executed. `.download` can be widened with `DOWNLOAD_ALLOWED_HOSTS`.

### Download flow

1. A per-process `ConcurrencyLimiter` caps concurrent downloads
   (`DOWNLOAD_MAX_CONCURRENT`, 1–4, default 2).
2. A unique temp directory is created under the OS temp dir.
3. yt-dlp metadata is fetched, then the media is downloaded with:
   * `--no-playlist --socket-timeout 20 --retries 3 --fragment-retries 3`
   * `--max-filesize <MAX_DOWNLOAD_BYTES>`
   * `--merge-output-format mp4` for video, `-x --audio-format mp3` for audio.
4. Player clients are tried in order (`YTDLP_CLIENTS`, default
   `default,tv,web_safari,web`). A failure is only retried with the next client
   when the error looks like a YouTube extraction/format problem.
5. HTTP 429 / "Too Many Requests" sets a process-wide cooldown
   (`YTDLP_COOLDOWN_MS`, default 10 minutes) so the bot stops hammering YouTube.
6. Transient failures are retried twice with exponential backoff + jitter.
7. The produced file is validated by **magic bytes**, not by its extension
   (`ftyp`/`webm`/`OggS`/`FLAC`/`RIFF`/`ID3`/…). Empty, tiny or wrong-kind files
   are rejected.
8. The temp directory is removed in a `finally` block, on success and failure.

### Self-update

`maybeUpdateYtDlp()` runs `yt-dlp -U` at most once per
`YTDLP_UPDATE_INTERVAL_MS` (default 24 hours). The last attempt is recorded in
`<STORAGE_DIR>/data/ytdlp-update.json` with mode `0600`. A failed update is
logged and does **not** break downloads; it is retried at the next interval.
Set `YTDLP_AUTO_UPDATE=false` to disable it entirely.

### Delivery

* Audio is sent as an MP3 audio message when it is under 100 MB, otherwise as a
  document.
* Video is converted to H.264/AAC MP4 when needed. Inline video is capped at
  `WA_VIDEO_LIMIT_BYTES` (default 60 MiB). Larger video is downscaled to 360p,
  and if it is still too large it is sent as a document (up to the WhatsApp
  document ceiling). If an inline send is rejected by the client, the file is
  retried as a document.
* There is no progress-message spam. Only a final success/failure message is
  sent.

## Commands

| Command | Aliases | Notes |
| --- | --- | --- |
| `.song <name or URL>` | `.ytmp3`, `.mp3`, `.music` | MP3 audio. |
| `.video <name or URL>` | `.ytvideo`, `.ytmp4`, `.mp4` | MP4 video; optional leading quality (`360`, `480`, `720`). |
| `.fbvideo <URL>` | `.facebook` | Facebook host allowlist. |
| `.ttvideo <URL>` | `.tiktok` | TikTok host allowlist. |
| `.download <name or URL>` | `.media` | Generic allowlisted host. |
| `.ytsearch <query>` | `.musicsearch`, `.videosearch` | Metadata only; downloads nothing. |

## Environment

```dotenv
MAX_DOWNLOAD_BYTES=1900000000
DOWNLOAD_TIMEOUT_MS=600000
DOWNLOAD_MAX_CONCURRENT=2
YTDLP_BIN=
YTDLP_CLIENTS=default,tv,web_safari,web
YTDLP_AUTO_UPDATE=true
YTDLP_UPDATE_INTERVAL_MS=86400000
YTDLP_COOLDOWN_MS=600000
# YTDLP_JS_RUNTIME=node
# YTDLP_NODE_PATH=
WA_VIDEO_LIMIT_BYTES=62914560
FFMPEG_TIMEOUT_MS=1800000
DOWNLOAD_ALLOWED_HOSTS=youtube.com,youtu.be,facebook.com,fb.watch,tiktok.com,instagram.com,twitter.com,x.com,vimeo.com,dailymotion.com,soundcloud.com
```

## Deployment

The Docker image installs `yt-dlp` with pip and sets:

```dockerfile
ENV YTDLP_BIN=/usr/local/bin/yt-dlp
```

For a local Windows run, install yt-dlp yourself and either put it on `PATH` or
set `YTDLP_BIN` to the executable. `ffmpeg-static` is used when `FFMPEG_PATH` is
not set.

## Diagnostics

`GET /api/yt-test?id=<videoId>&token=<TEST_TOKEN>` runs the real pipeline in the
running container:

* no flags — metadata / format count.
* `&dl=1` — a small audio download.
* `&raw=1` — verbose extractor output filtered to useful lines.

The endpoint returns `403` when `TEST_TOKEN` is unset or does not match, and
uses a constant-time comparison. It never returns cookies or credentials.

## Known limitations (honest list)

* **Datacenter IPs can still be blocked.** YouTube may answer a cloud IP with
  "Sign in to confirm you're not a bot". No anonymous strategy guarantees
  otherwise. The bot reports this honestly instead of pretending it worked.
* **Private, members-only and age-restricted videos cannot be downloaded**
  without an account, by design.
* **Live streams and premieres are not reliable.**
* **Self-update can fail** on a read-only filesystem or a distro-managed
  yt-dlp. Downloads keep working with the installed version; update the image
  instead.
* **YouTube changes its player regularly.** When extraction breaks, updating
  yt-dlp is the fix. The diagnostics endpoint exists to check this quickly.
* **No live YouTube test was performed in this environment.** The offline
  regression tests validate parsing, argv construction, retries, validation and
  the no-cookie guarantee; they do not prove that YouTube accepts this host's IP
  today.

## Regression tests

```bash
node scripts/test-core.js
```

Covers ID parsing, target parsing, argv (asserting that no `--cookies` /
`po_token` / `SID=` ever appears), error classification, loose JSON parsing, and
a source scan that fails if `EMBEDDED_COOKIES_B64` or a cookie-looking string
returns.
