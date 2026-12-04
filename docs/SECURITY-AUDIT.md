# Security and reliability audit — 2026-12-03

Project: Dobby / `danuwa-md` WhatsApp assistant (Baileys, Node.js).
Scope: local working copy only. Nothing was committed, pushed, deployed, or
removed from a WhatsApp session, and no credential was rotated as part of this
work.

Backup taken before the changes:

```
C:\Users\tharu\AppData\Local\Temp\opencode\dobby-backup-20261203-205058.zip
```

Source only (`node_modules`, `data` and session folders excluded).

---

## 1. Executive summary

The assistant was hardened around five goals:

1. remove the embedded YouTube credentials and the manual PO-token pipeline;
2. centralise URL/SSRF, path, token and redaction handling;
3. make anti-delete, `.vv` and presence independent of message processing;
4. make `.movie`/`.film` deliver a usable file with no quality menu;
5. add a private, curated, hash-verified plugin marketplace.

The code is now English-first for all bot UI text. Existing WhatsApp
connection/session handling and the command architecture were preserved.

**What is proven:** 121 offline checks pass, syntax is clean for 54 JavaScript
files, and no Sinhala text remains in `index.js`, `plugins/**` or `lib/**`.

**What is not proven:** live WhatsApp rendering, live anti-delete delivery, live
YouTube extraction from this host, and live film downloads. Those require a
real account and network and were **not** run here. They are listed as
"implemented, not live-tested" below.

---

## 2. YouTube credentials removed

The old `plugins/download.js` contained a base64 cookie jar
(`EMBEDDED_COOKIES_B64`) and relied on `bgutil-ytdlp-pot-provider`.

That block was removed from the active source. The new downloader
(`lib/youtube.js`) passes no `--cookies`, no `po_token`, no `visitor_data` and no
authenticated player client. `scripts/test-core.js` fails the build if
`EMBEDDED_COOKIES_B64`, `bgutil`, `po_token` or a cookie-looking `SID=` value
reappears in the downloader source.

See `docs/YOUTUBE-DOWNLOADER.md` for the full design.

> **Owner action still required:** removing the code does not remove the secret
> from Git history, forks, CI logs or the remote. Revoke the YouTube sessions
> that the old cookie jar belonged to and scrub the repository history. This
> working copy has no `.git` directory, so that cannot be done here.

---

## 3. Security controls

### 3.1 SSRF and URL handling — `lib/security.js`

* Only `http`/`https`; URLs with embedded credentials are rejected.
* `localhost`, `*.local`, `*.internal` and private/loopback/link-local/metadata
  IPv4 and IPv6 ranges are refused.
* Hostnames are resolved and **every** resolved address is checked.
* Redirects are followed manually and **each hop is re-validated**
  (max 5), so a public URL cannot redirect to `169.254.169.254`.
* Requests have a timeout, a redirect limit and a response-size limit.
* `safeFetch*`, `limitStream`, `sanitizeFileName` and `safeJoin` are shared by
  the film scraper, the generic downloader, the screenshot/profile-picture
  commands and the plugin loader.
* `redact()` strips Google keys, JWTs, auth headers, cookies and generic
  token/api-key/password values from logs and user-facing error text.

### 3.2 Authorization — `lib/auth.js`

* Owner-only commands are declared with `fromMe: true` at registration and
  enforced by the dispatcher via `authorizePlugin()`.
* `key.fromMe` (server-signed) is accepted; otherwise the configured owner
  number or the bot's own number is required.
* Tokens (`TEST_TOKEN`, plugin approval tokens) use constant-time comparison
  and an empty expected token never matches.

### 3.3 File handling

* Downloads go to a unique OS temp directory, never into a WhatsApp session
  directory.
* Media is validated by magic bytes and size; a server-supplied filename is
  never trusted.
* Temp directories are removed in `finally`, on success and failure.
* Film downloads are bounded (`FILM_MAX_BYTES`), resume from `.part`, and are
  deleted after a successful send by default.
* `safeJoin` rejects path traversal for every plugin and catalogue path.

### 3.4 Anti-delete / anti-edit — `lib/messageCache.js`

* Bounded cache: `ANTIDELETE_CACHE_MAX` (default 2000) and
  `ANTIDELETE_CACHE_TTL_MIN` (default 24 h).
* Only metadata and a short text preview are kept. **Media is never stored.**
* Duplicate Baileys updates are suppressed with a short-lived fingerprint.
* Optional persistence (`ANTIDELETE_PERSIST_METADATA=true`) writes a capped,
  `0600` JSON snapshot so a restart does not erase every notice. The file
  contains private message text and is documented as a privacy-sensitive
  opt-in; it lives on the owner's own volume.
* Notices are sent to the linked account's own self-chat, so they work even
  when `BOT_OWNER` is not set.

### 3.5 View-once — `lib/viewonce.js`

* Capture starts when the message arrives, because WhatsApp removes the media
  after it has been opened.
* The bytes stay **in memory only**, with a TTL (`VIEWONCE_CACHE_MIN`, default
  120 min), a total byte cap (`VIEWONCE_CACHE_MB`, default 40 MB) and an entry
  cap (`VIEWONCE_CACHE_MAX`, default 100).
* `.vv` waits up to 4 s for an in-flight capture, then falls back to the quoted
  message. If neither works it returns an honest failure instead of a fake
  success.
* The arrival notice now states that media is kept in memory for `.vv` only and
  is never written to disk.

### 3.6 Presence — `lib/presence.js`

* Presence is a runtime controller attached per socket, independent of message
  handling, downloads and the scheduler.
* `.online on/off` toggles it immediately; `on` re-announces every 60 s.
* `ALWAYS_ONLINE=false` remains the environment default.
* Platform limitation documented: another device on the same account can still
  make the account appear online.

### 3.7 Plugin marketplace — `lib/pluginManager.js`

* Only curated packages under `plugin-packages/` are installable; the catalogue
  is the allowlist.
* SHA-256 integrity is verified **before install** and again **before enable**.
  A tampered file blocks enable.
* Packages with sensitive permissions (`network`, `whatsapp`, `scheduler`,
  `filesystem`, `exec`, `secrets`, `public-commands`) need an explicit,
  time-limited approval token.
* Plugins are **never installed or enabled automatically**. Installed packages
  start disabled.
* Plugins receive a narrow API: command registration, a scoped logger, config,
  the security helpers, version info and a private data directory. They never
  receive the WhatsApp socket, credentials or session files.
* Manifest validation rejects path traversal, symlinks, oversized files, too
  many files, unknown permissions and a version newer than the running app.
* **Honest limitation:** a plugin is JavaScript running in the same Node.js
  process. Permissions are enforced by the loader and by code review, not by an
  OS sandbox. Install only packages you trust.

### 3.8 HTTP endpoints — `index.js`

* `/` and `/health` expose status and counts only. Disk paths and the largest
  volume files are returned only with a valid `TEST_TOKEN`.
* `/api/yt-test` requires `TEST_TOKEN` (constant-time check) and returns
  diagnostics without cookies or credentials.
* `x-powered-by` is disabled.

### 3.9 Dependencies

* `npm install` required `--allow-git=all` because Baileys depends on a Git
  `libsignal` package.
* No new dependency was added for the marketplace or the downloader.
* `npm ls --depth=0` is consistent at version `1.4.0`.

---

## 4. Verification status

### 4.1 Completed and tested offline

| Area | Evidence |
| --- | --- |
| Syntax | `node scripts/check.js` — 54/54 files pass `node --check`. |
| Core security/reliability | `node scripts/test-core.js` — 28 checks: private IP ranges, URL parsing, SSRF host checks, redaction, constant-time compare, filename/path safety, body limits, backoff, concurrency, YouTube parsing/argv/error classification, no-cookie source scan, anti-delete cache, presence, view-once, marketplace install/approve/tamper, English scan. |
| Branding/mode/help | `node scripts/test-branding.js` — 16 checks, including "every registered command has usage instructions" and alias resolution. |
| Interactive menus | `node scripts/test-interactive.js` — 21 checks (payload shapes, navigation, prompts, confirmations, pagination, permissions, duplicate suppression, per-user isolation, self-chat fallback, welcome/goodbye, scheduler). |
| Film downloader | `node scripts/test-film.js` — 32 checks (SSRF, parsers, resolution, resume, auto-quality selection, ownership, document delivery, session isolation). |
| Movie/catalogue | `node scripts/test-movie.js` — 24 checks (title matching, catalogue, delivery fallbacks, browser disabled path, Playwright allowlist). |
| English-only UI | `scripts/test-core.js` scans `index.js`, `plugins/**` and `lib/**` for Sinhala and fails on any hit. |

Run everything with:

```bash
npm test
```

`npm test` runs core → branding → interactive → film → movie and stops on the
first failure.

### 4.2 Implemented, but not live-tested here

These are wired and covered by offline fakes, but were **not** exercised against
a real WhatsApp account or the real external service:

* A real `.song` / `.video` / `.fbvideo` / `.ttvideo` download from this host.
* Native button/list rendering on real WhatsApp clients.
* Anti-delete/anti-edit notices arriving in a real self-chat.
* `.vv` capture and retrieval across a real view-once message.
* `.online on/off` actually changing the account's presence on a phone.
* A real `.movie` / `.film` search, download and document send.
* Marketplace install/enable on a deployed container with a real volume.

### 4.3 Not implemented

* No OS-level sandbox for marketplace plugins (documented limitation).
* No automatic Git-history scrubbing (the working copy has no `.git`).
* No automatic credential rotation.
* No guarantee against YouTube blocking a datacenter IP; the bot reports the
  failure honestly.
* No multi-tenant isolation: this is built for one owner's personal use.

### 4.4 Remaining risks

| Risk | Severity | Mitigation / note |
| --- | --- | --- |
| Old YouTube cookies still in Git history/remotes | **High** | Owner must revoke those sessions and scrub history. Removing the source block alone is not enough. |
| DNS rebinding between the check and the socket | Medium | Common SSRF paths are closed per hop; a fully rebinding-proof design needs a pinned-IP HTTP agent. |
| Marketplace plugin runs in-process | Medium | Curated catalogue + hashes + approval + narrow API; no OS sandbox. |
| Anti-delete metadata persistence contains private text | Medium | Off by default; `0600`; capped; owner-volume only. |
| View-once bytes held in memory | Low–Medium | Bounded by TTL, total bytes and entry count; never written to disk. |
| YouTube extraction breakage | Medium | Throttled self-update, client fallback, diagnostics endpoint, honest error messages. |
| Live streams / private / age-restricted media | Low | Explicitly unsupported and reported. |
| No live test evidence in this report | Medium | Clearly separated above; do not treat offline tests as live proof. |

---

## 5. Owner actions before production

1. **Revoke the YouTube sessions** that the old cookie jar belonged to
   (Google Account → Security → Third-party apps / devices), then change the
   account password if the jar may have leaked.
2. **Scrub the real repository history** for `EMBEDDED_COOKIES_B64` and any
   cookie-looking strings, then force-push and invalidate old forks/CI caches.
3. Set a strong `TEST_TOKEN` if the diagnostics endpoints are enabled, or leave
   it blank to keep them closed.
4. Install `yt-dlp` on the host (the Dockerfile does this with pip and sets
   `YTDLP_BIN`) and confirm `GET /api/yt-test?token=…` reports formats.
5. Keep `STORAGE_DIR` on a persistent volume; do not put it inside a WhatsApp
   session directory.
6. Review any marketplace plugin before approving sensitive permissions.
7. Run the live checks in §4.2 on a staging account before relying on them.

---

## 6. Rollback

Restore the backup zip over the working copy, then reinstall dependencies:

```powershell
# Stop the bot first.
Expand-Archive -LiteralPath "C:\Users\tharu\AppData\Local\Temp\opencode\dobby-backup-20261203-205058.zip" -DestinationPath "<restore-dir>" -Force
npm install --allow-git=all --no-audit --no-fund --ignore-scripts
npm test
```

The backup is source-only. Session folders and `data/` were intentionally not
included, so they are unaffected by a restore.

---

## 7. Files added or materially changed

Added:

* `lib/security.js`, `lib/backoff.js`, `lib/tempFiles.js`, `lib/auth.js`,
  `lib/logger.js`, `lib/youtube.js`, `lib/messageCache.js`, `lib/presence.js`,
  `lib/viewonce.js`, `lib/pluginManager.js`
* `plugins/plugins.js`
* `plugin-packages/notes`, `plugin-packages/link-preview`,
  `plugin-packages/catalog.json`
* `scripts/build-plugin-catalog.js`, `scripts/test-core.js`
* `docs/YOUTUBE-DOWNLOADER.md`, `docs/SECURITY-AUDIT.md` (this file)

Materially changed:

* `index.js` (redacting logger, auth, plugin loading, anti-delete, view-once,
  presence, token-protected diagnostics, English notices)
* `plugins/download.js` (new downloader, no cookies/PO tokens, document
  fallback, no progress spam)
* `plugins/movie.js`, `lib/filmSource.js`, `lib/filmDownload.js`,
  `lib/mediaDelivery.js` (English, automatic quality selection, direct
  delivery)
* `plugins/general.js` (English `.vv` and helpers)
* `plugins/owner.js`, `plugins/schedule.js`, `plugins/group.js`,
  `plugins/vision.js`, `plugins/ai.js`, `plugins/playwrightdl.js`,
  `lib/gemini.js`, `lib/usage.js`, `lib/commandList.js`,
  `lib/interactive/*` (English UI)
* `Dockerfile` (pip `yt-dlp`, no PO-token provider, no Git)
* `.env.example` (downloader/anti-delete/view-once/plugin/diagnostic settings)
* `package.json` / `package-lock.json` (version `1.4.0`, test scripts)
* `scripts/test-branding.js`, `scripts/test-film.js` (new behaviour/text)
* Removed the obsolete `scripts/test-ytdlp-runner.js` (it tested an interface
  that no longer exists).

---

## 8. Honest conclusion

The requested security and reliability work is implemented and covered by 121
offline checks. The highest-priority secret issue — the embedded YouTube cookie
jar — is removed from the active source, but **it cannot be fully resolved from
this machine** because the working copy has no Git history and no credentials
were rotated. Live WhatsApp, YouTube and film behaviour remains unverified until
the owner runs it on a real account. This report does not claim otherwise.
