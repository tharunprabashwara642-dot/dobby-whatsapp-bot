'use strict';
/**
 * Offline regression tests for the security and reliability core:
 *   - lib/security.js   (SSRF/URL/path/redaction helpers)
 *   - lib/backoff.js    (retry + concurrency)
 *   - lib/youtube.js    (ID parsing, argv, error classification)
 *   - lib/messageCache.js (bounded anti-delete cache)
 *   - lib/presence.js   (runtime presence switch)
 *   - lib/pluginManager.js (curated install/approve/enable/disable)
 *   - lib/viewonce.js   (view-once detection)
 *   - English-only scan of user-facing source
 *
 *   node scripts/test-core.js
 *
 * No network and no WhatsApp connection.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dobby-core-'));
process.env.STORAGE_DIR = tempRoot;
process.env.ANTIDELETE_PERSIST_METADATA = 'false';
process.env.ALWAYS_ONLINE = 'true';
process.env.INTERACTIVE_ENABLED = 'true';

const security = require('../lib/security');
const backoff = require('../lib/backoff');
const youtube = require('../lib/youtube');
const messageCache = require('../lib/messageCache');
const presence = require('../lib/presence');
const viewonce = require('../lib/viewonce');

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(` FAIL ${name}\n      ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

(async () => {
  /* ── security ──────────────────────────────────────────────────────────── */

  console.log('\nsecurity');

  await check('private IPv4 and IPv6 ranges are rejected', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1']) {
      assert.strictEqual(security.isPrivateIp(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
      assert.strictEqual(security.isPrivateIp(ip), false, ip);
    }
    assert.strictEqual(security.isPrivateIp('::1'), true);
    assert.strictEqual(security.isPrivateIp('fd00::1'), true);
    assert.strictEqual(security.isPrivateIp('fe80::1'), true);
    assert.strictEqual(security.isPrivateIp('2606:4700:4700::1111'), false);
  });

  await check('parseHttpUrl rejects bad protocols and embedded credentials', () => {
    assert.throws(() => security.parseHttpUrl('file:///etc/passwd'), /http/i);
    assert.throws(() => security.parseHttpUrl('ftp://example.com/a'), /http/i);
    assert.throws(() => security.parseHttpUrl('https://user:pass@example.com/'), /credentials/i);
    assert.throws(() => security.parseHttpUrl('not a url'), /Invalid URL/i);
    assert.strictEqual(security.parseHttpUrl('https://example.com/a?b=1').toString(), 'https://example.com/a?b=1');
  });

  await check('assertPublicUrl blocks localhost and private IPs without DNS', async () => {
    await assert.rejects(() => security.assertPublicUrl('http://127.0.0.1/'), /private/i);
    await assert.rejects(() => security.assertPublicUrl('http://localhost/'), /private/i);
    await assert.rejects(() => security.assertPublicUrl('http://169.254.169.254/latest/meta-data/'), /private/i);
    await assert.rejects(() => security.assertPublicUrl('http://10.1.2.3/'), /private/i);
  });

  await check('host allowlist accepts exact hosts and subdomains only', () => {
    assert.strictEqual(security.hostAllowed('www.youtube.com', ['youtube.com']), true);
    assert.strictEqual(security.hostAllowed('youtube.com', ['youtube.com']), true);
    assert.strictEqual(security.hostAllowed('evilyoutube.com', ['youtube.com']), false);
    assert.strictEqual(security.hostAllowed('youtube.com.evil.example', ['youtube.com']), false);
    assert.strictEqual(security.hostAllowed('anything.example', []), true);
  });

  await check('redact removes cookies, keys, JWTs and auth headers', () => {
    const text = [
      'SID=abc; HSID=def; LOGIN_INFO=secret',
      'AIza' + 'A'.repeat(30),
      'Authorization: Bearer abc.def.ghi',
      'api_key=supersecret',
      'eyJ' + 'a'.repeat(12) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12),
    ].join('\n');
    const clean = security.redact(text);
    assert.ok(!/SID=abc/.test(clean));
    assert.ok(!/AIza/.test(clean));
    assert.ok(!/supersecret/.test(clean));
    assert.ok(/REDACTED/.test(clean));
  });

  await check('constantTimeEqual is correct for equal, unequal and empty values', () => {
    assert.strictEqual(security.constantTimeEqual('abc', 'abc'), true);
    assert.strictEqual(security.constantTimeEqual('abc', 'abd'), false);
    assert.strictEqual(security.constantTimeEqual('abc', 'abcd'), false);
    assert.strictEqual(security.constantTimeEqual('', ''), false);
  });

  await check('sanitizeFileName strips path separators and control characters', () => {
    const cleaned = security.sanitizeFileName('..\\a/b:c*?"<>|');
    assert.ok(!/[\\/:*?"<>|\x00-\x1f]/.test(cleaned), cleaned);
    assert.ok(!cleaned.startsWith('.'));
    assert.strictEqual(security.sanitizeFileName('a/b:c'), 'a_b_c');
    assert.strictEqual(security.sanitizeFileName('CON'), '_CON');
    assert.strictEqual(security.sanitizeFileName(''), 'file');
  });

  await check('safeJoin prevents path traversal', () => {
    const base = path.join(tempRoot, 'base');
    fs.mkdirSync(base, { recursive: true });
    assert.strictEqual(security.safeJoin(base, 'a/b'), path.join(base, 'a', 'b'));
    assert.throws(() => security.safeJoin(base, '../escape'), /escapes/i);
    assert.throws(() => security.safeJoin(base, '..\\escape'), /escapes/i);
  });

  await check('readBodyLimited enforces the byte ceiling', async () => {
    const stream = new Blob([Buffer.alloc(64)]).stream();
    const buf = await security.readBodyLimited(stream, 128);
    assert.strictEqual(buf.length, 64);
    const small = new Blob([Buffer.alloc(64)]).stream();
    await assert.rejects(() => security.readBodyLimited(small, 10), /larger/i);
  });

  /* ── backoff ───────────────────────────────────────────────────────────── */

  console.log('\nbackoff');

  await check('computeDelay grows exponentially and respects the cap', () => {
    const a = backoff.computeDelay(0, { baseMs: 100, capMs: 10000, jitterRatio: 0 });
    const b = backoff.computeDelay(3, { baseMs: 100, capMs: 10000, jitterRatio: 0 });
    const c = backoff.computeDelay(20, { baseMs: 100, capMs: 10000, jitterRatio: 0 });
    assert.strictEqual(a, 100);
    assert.strictEqual(b, 800);
    assert.strictEqual(c, 10000);
  });

  await check('withRetry retries transient failures and stops on noRetry', async () => {
    let calls = 0;
    const value = await backoff.withRetry(async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('HTTP 503'), { retryable: true });
      return 'ok';
    }, { retries: 3, baseMs: 1, capMs: 2, jitterRatio: 0, shouldRetry: () => true });
    assert.strictEqual(value, 'ok');
    assert.strictEqual(calls, 3);

    let attempts = 0;
    await assert.rejects(() => backoff.withRetry(async () => {
      attempts += 1;
      throw Object.assign(new Error('boom'), { retryable: false });
    }, { retries: 3, baseMs: 1, shouldRetry: () => false }), /boom/);
    assert.strictEqual(attempts, 1);
  });

  await check('ConcurrencyLimiter never exceeds its maximum', async () => {
    const limiter = new backoff.ConcurrencyLimiter(2);
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 8 }, () => limiter.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
    })));
    assert.strictEqual(peak, 2);
    assert.strictEqual(limiter.stats().completed, 8);
  });

  /* ── youtube ───────────────────────────────────────────────────────────── */

  console.log('\nyoutube');

  await check('extractYouTubeId accepts every public URL form and rejects others', () => {
    assert.strictEqual(youtube.extractYouTubeId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.strictEqual(youtube.extractYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.strictEqual(youtube.extractYouTubeId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.strictEqual(youtube.extractYouTubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.strictEqual(youtube.extractYouTubeId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.strictEqual(youtube.extractYouTubeId('https://example.com/watch?v=dQw4w9WgXcQ'), '');
    assert.strictEqual(youtube.extractYouTubeId('https://www.youtube.com/watch?v=short'), '');
  });

  await check('parseYouTubeTarget turns an ID/URL into a canonical watch URL and text into search', () => {
    assert.deepStrictEqual(youtube.parseYouTubeTarget('dQw4w9WgXcQ'), {
      kind: 'video', id: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', query: '',
    });
    const search = youtube.parseYouTubeTarget('Shape of You');
    assert.strictEqual(search.kind, 'search');
    assert.strictEqual(search.url, 'ytsearch1:Shape of You');
    assert.throws(() => youtube.parseYouTubeTarget('https://vimeo.com/123'), /Only public YouTube links/i);
    assert.throws(() => youtube.parseYouTubeTarget('   '), /Give a song/i);
  });

  await check('download argv requests mp4 and never passes cookies or a PO token', () => {
    const video = youtube.buildDownloadArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', { mode: 'video', maxHeight: 720 });
    const audio = youtube.buildDownloadArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', { mode: 'audio' });
    const joined = [...video, ...audio].join(' ');
    assert.ok(video.includes('--merge-output-format') && video.includes('mp4'));
    assert.ok(video.some(arg => /height<=720/.test(arg)));
    assert.ok(audio.includes('-x') && audio.includes('mp3'));
    assert.ok(!/--cookies|po_token|po-token|visitor_data/i.test(joined));
    assert.ok(!/SID=|HSID=|SAPISID=/.test(joined));
  });

  await check('classifyError maps common failures to honest English messages', () => {
    const cases = [
      [Object.assign(new Error('HTTP 429'), { code: 'RATE_LIMIT' }), 'RATE_LIMIT'],
      [new Error('Sign in to confirm you are not a bot'), 'BOT_CHECK'],
      [new Error('Private video'), 'PRIVATE'],
      [new Error('This video is age-restricted'), 'AGE'],
      [new Error('not available in your country'), 'GEO'],
      [new Error('Video unavailable'), 'UNAVAILABLE'],
      [new Error('Requested format is not available'), 'FORMAT'],
      [new Error('yt-dlp is not installed'), 'YTDLP_MISSING'],
      [new Error('ECONNRESET'), 'NETWORK'],
    ];
    for (const [err, code] of cases) {
      const result = youtube.classifyError(err);
      assert.strictEqual(result.code, code, `${err.message} -> ${result.code}`);
      assert.ok(result.message.length > 10);
    }
  });

  await check('parseJsonLoose tolerates log lines around JSON', () => {
    assert.deepStrictEqual(youtube.parseJsonLoose('log\n{"a":1}\n'), { a: 1 });
    assert.deepStrictEqual(youtube.parseJsonLoose('x\n[1,2]\n'), [1, 2]);
    assert.throws(() => youtube.parseJsonLoose('nothing here'), /JSON/i);
  });

  await check('parseJsonLoose keeps working for large real metadata (>400 KB)', () => {
    // Regression: the process runner used to slice stdout at 400 000 chars,
    // which cut a 688 KB metadata document in half and reported "malformed JSON".
    const big = {
      id: 'dQw4w9WgXcQ',
      title: 'Rick Astley - Never Gonna Give You Up',
      description: 'x'.repeat(700000),
      formats: Array.from({ length: 500 }, (_, i) => ({ format_id: String(i), ext: 'mp4', height: 720 })),
    };
    const serialized = JSON.stringify(big);
    assert.ok(serialized.length > 400000, 'fixture must exceed the old 400 000 char cap');
    assert.deepStrictEqual(youtube.parseJsonLoose(serialized), big);
    assert.strictEqual(youtube.parseJsonLoose(`progress line\n${serialized}\n`).id, big.id);
  });

  await check('parseJsonLoose ignores braces and brackets inside strings and log tails', () => {
    const value = { a: 'value with } and ] inside', b: [1, 2, { c: '}' }] };
    const text = `[download] 100% of ~3MiB\n${JSON.stringify(value)}\n[debug] {not json}`;
    assert.deepStrictEqual(youtube.parseJsonLoose(text), value);
  });

  await check('parseJsonLoose reports incomplete documents honestly', () => {
    const cut = '{"id":"abc","formats":[{"a":1}';
    assert.throws(() => youtube.parseJsonLoose(cut), /incomplete JSON/i);
  });

  await check('classifyError explains extractor JSON/output failures', () => {
    assert.strictEqual(youtube.classifyError(Object.assign(new Error('yt-dlp returned malformed JSON metadata.'), { code: 'BAD_JSON' })).code, 'EXTRACTOR');
    assert.strictEqual(youtube.classifyError(Object.assign(new Error('yt-dlp produced more than 32 MB of output.'), { code: 'OUTPUT_TOO_LARGE' })).code, 'TOO_LARGE');
  });

  await check('the downloader source contains no embedded YouTube cookies', () => {
    for (const file of ['lib/youtube.js', 'plugins/download.js']) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert.ok(!/EMBEDDED_COOKIES_B64/.test(text), `${file} still references EMBEDDED_COOKIES_B64`);
      assert.ok(!/SID=[A-Za-z0-9_-]{10,}/.test(text), `${file} looks like it contains a real cookie`);
      assert.ok(!/bgutil|po_token|PO_TOKEN/i.test(text), `${file} references a PO token`);
    }
  });

  /* ── message cache ─────────────────────────────────────────────────────── */

  console.log('\nmessageCache');

  await check('remember/get/firstUpdate/touch/remove behave like a bounded cache', () => {
    messageCache.remember({ id: 'm1', chat: 'c', sender: 's', text: 'hello', at: Date.now() });
    assert.strictEqual(messageCache.get('m1').text, 'hello');
    assert.strictEqual(messageCache.firstUpdate('m1:revoke'), true);
    assert.strictEqual(messageCache.firstUpdate('m1:revoke'), false);
    messageCache.touch('m1', { text: 'edited' });
    assert.strictEqual(messageCache.get('m1').text, 'edited');
    assert.strictEqual(messageCache.recordDelete('s'), 1);
    assert.strictEqual(messageCache.recordDelete('s'), 2);
    messageCache.remove('m1');
    assert.strictEqual(messageCache.get('m1'), null);
    assert.ok(messageCache.stats().max >= 100);
  });

  /* ── presence ──────────────────────────────────────────────────────────── */

  console.log('\npresence');

  await check('runtime presence toggles without touching message handling', () => {
    const calls = [];
    const fake = { sendPresenceUpdate: async value => { calls.push(value); } };
    presence.set(true);
    presence.attach('acct', fake);
    assert.strictEqual(calls[calls.length - 1], 'available');
    presence.set(false);
    assert.strictEqual(calls[calls.length - 1], 'unavailable');
    assert.strictEqual(presence.online, false);
    presence.detach('acct');
    assert.strictEqual(presence.status().sockets, 0);
    presence.set(true);
    assert.strictEqual(presence.online, true);
  });

  /* ── view-once detection ───────────────────────────────────────────────── */

  console.log('\nviewonce');

  await check('findViewOnce unwraps V2/V2Extension wrappers and ignores normal media', () => {
    const wrapped = { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, mimetype: 'image/jpeg' } } } };
    assert.deepStrictEqual(viewonce.findViewOnce({ message: wrapped }).type, 'imageMessage');
    const ext = { viewOnceMessageV2Extension: { message: { videoMessage: { viewOnce: true } } } };
    assert.strictEqual(viewonce.findViewOnce({ message: ext }).type, 'videoMessage');
    assert.strictEqual(viewonce.findViewOnce({ message: { imageMessage: { mimetype: 'image/jpeg' } } }), null);
    assert.strictEqual(viewonce.findViewOnce({}), null);
  });

  await check('waitFor and get return null for unknown ids', async () => {
    assert.strictEqual(await viewonce.waitFor('missing', 10), null);
    assert.strictEqual(viewonce.get('missing'), null);
    assert.strictEqual(viewonce.status('missing').status, 'missing');
  });

  /* ── anti-delete media + view-once relay ──────────────────────────────── */

  console.log('\nmediaCache / viewOnceRelay / branding');

  const mediaCache = require('../lib/mediaCache');
  const relay = require('../lib/viewOnceRelay');
  const branding = require('../lib/branding');

  await check('mediaCache is bounded and honest about unknown ids', async () => {
    assert.strictEqual(await mediaCache.waitFor('missing', 10), null);
    assert.strictEqual(mediaCache.get('missing'), null);
    const stats = mediaCache.stats();
    assert.ok(stats.maxBytes >= 5 * 1024 * 1024, 'a real memory budget is configured');
    assert.ok(stats.ttlMinutes >= 1);
    assert.ok(['all', 'private', 'off'].includes(stats.mode));
    assert.strictEqual(await mediaCache.capture(null), null);
  });

  await check('view-once relay caption names the sender and the chat', () => {
    const text = relay.captionFor(
      { sender: '94770000000@s.whatsapp.net', pushName: 'Kasun', at: Date.UTC(2026, 11, 4, 10, 30), kind: 'image' },
      { key: { remoteJid: '94770000000@s.whatsapp.net' } },
      'Private chat',
    );
    assert.ok(text.includes('View-once saved'));
    assert.ok(text.includes('Kasun'));
    assert.ok(text.includes('94770000000'));
    assert.ok(text.includes('Private chat'));
  });

  await check('view-once relay never sends the same message twice', () => {
    assert.strictEqual(relay.alreadySent('dedupe-1'), false);
    assert.strictEqual(relay.alreadySent('dedupe-1'), true);
    assert.strictEqual(relay.alreadySent(''), false);
  });

  await check('branding banner is remembered once per chat, outside session dirs', () => {
    assert.ok(branding.NAME.length > 0);
    assert.strictEqual(branding.hasBanner(), true, 'the bundled banner asset exists');
    assert.strictEqual(branding.hasSeen('acct', 'chat-1'), false);
    assert.strictEqual(branding.markSeen('acct', 'chat-1'), true);
    assert.strictEqual(branding.hasSeen('acct', 'chat-1'), true);
    assert.strictEqual(branding.markSeen('acct', 'chat-1'), false);
    const file = branding.seenFile().replace(/\\/g, '/');
    assert.ok(file.startsWith(tempRoot.replace(/\\/g, '/')), 'state lives under STORAGE_DIR');
    assert.ok(!/auth_info_baileys|\/sessions\//.test(file));
  });

  /* ── plugin marketplace ────────────────────────────────────────────────── */

  console.log('\npluginManager');

  const manager = require('../lib/pluginManager');

  await check('compareVersions orders semver correctly', () => {
    assert.strictEqual(manager.compareVersions('1.2.3', '1.2.4'), -1);
    assert.strictEqual(manager.compareVersions('1.10.0', '1.9.0'), 1);
    assert.strictEqual(manager.compareVersions('2.0.0', '2.0.0'), 0);
    assert.strictEqual(manager.compareVersions('v1.0.0', '1.0.0'), 0);
  });

  await check('the curated catalogue lists the bundled packages', () => {
    const names = manager.loadCatalog().map(entry => entry.name);
    assert.ok(names.includes('notes'), names.join(','));
    assert.ok(names.includes('link-preview'), names.join(','));
  });

  await check('install verifies integrity, then enable/disable/uninstall work', async () => {
    const result = await manager.install('notes');
    assert.strictEqual(result.name, 'notes');
    assert.strictEqual(result.needsApproval, false);
    assert.ok(fs.existsSync(path.join(tempRoot, 'optional-plugins', 'notes', '.integrity.json')));
    await manager.enable('notes');
    assert.strictEqual(manager.list().find(item => item.name === 'notes').enabled, true);
    manager.disable('notes');
    assert.strictEqual(manager.isCommandDisabled('note'), true);
    manager.uninstall('notes');
    assert.strictEqual(manager.list().some(item => item.name === 'notes'), false);
  });

  await check('sensitive permissions require an explicit, correct approval token', async () => {
    const result = await manager.install('link-preview');
    assert.strictEqual(result.needsApproval, true);
    assert.ok(result.approvalToken.length >= 8);
    assert.throws(() => manager.approve('link-preview', 'wrong-token'), /incorrect/i);
    manager.approve('link-preview', result.approvalToken);
    await manager.enable('link-preview');
    assert.strictEqual(manager.list().find(item => item.name === 'link-preview').enabled, true);
    manager.uninstall('link-preview');
  });

  await check('tampering with an installed package blocks enable', async () => {
    await manager.install('notes');
    const file = path.join(tempRoot, 'optional-plugins', 'notes', 'index.js');
    fs.appendFileSync(file, '\n// tampered\n');
    await assert.rejects(() => manager.enable('notes'), /Integrity check failed/i);
    manager.uninstall('notes').catch?.(() => {});
    fs.rmSync(path.join(tempRoot, 'optional-plugins', 'notes'), { recursive: true, force: true });
  });

  /* ── English-only scan ─────────────────────────────────────────────────── */

  console.log('\nEnglish text');

  await check('no Sinhala text remains in user-facing source files', () => {
    const roots = ['index.js', 'plugins', 'lib'];
    const offenders = [];
    const walk = target => {
      const full = path.join(ROOT, target);
      if (!fs.existsSync(full)) return;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(full)) {
          if (name === 'node_modules') continue;
          walk(path.join(target, name));
        }
        return;
      }
      if (!full.endsWith('.js')) return;
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      lines.forEach((line, index) => {
        if (/[\u0D80-\u0DFF]/.test(line)) offenders.push(`${target}:${index + 1}`);
      });
    };
    for (const target of roots) walk(target);
    assert.deepStrictEqual(offenders, [], `Sinhala text remains at: ${offenders.join(', ')}`);
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log(`\n${passed} checks passed${process.exitCode ? ', some FAILED' : ''}\n`);
})();
