'use strict';
/**
 * Small, dependency-free retry and concurrency primitives.
 * Used by the YouTube downloader, the film downloader and the marketplace.
 */

function computeDelay(attempt, { baseMs = 800, capMs = 30000, jitterRatio = 0.25 } = {}) {
  const n = Math.max(0, Number(attempt) || 0);
  const raw = Math.min(capMs, baseMs * (2 ** Math.min(n, 10)));
  const jitter = raw * jitterRatio * Math.random();
  return Math.max(0, Math.round(raw + jitter));
}

// Do not unref: an awaited retry delay must keep the process alive until it
// fires, otherwise a short-lived process can exit with the retry still pending.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function defaultShouldRetry(err) {
  if (!err) return false;
  if (err.retryable === false || err.noRetry === true) return false;
  if (err.code === 'ABORTED') return false;
  const message = String(err.message || err);
  return /timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network|temporar|HTTP 5\d\d|HTTP 429|Too Many Requests|rate.?limit/i.test(message);
}

async function withRetry(fn, options = {}) {
  const {
    retries = 2,
    baseMs = 800,
    capMs = 20000,
    jitterRatio = 0.25,
    shouldRetry = defaultShouldRetry,
    onRetry,
    signal,
  } = options;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw Object.assign(new Error('Aborted'), { code: 'ABORTED' });
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= retries || !shouldRetry(err)) throw err;
      const delay = computeDelay(attempt, { baseMs, capMs, jitterRatio });
      try { onRetry?.(err, attempt + 1, delay); } catch { /* listener errors are not fatal */ }
      await sleep(delay);
    }
  }
  throw lastError;
}

class ConcurrencyLimiter {
  constructor(max = 2) {
    this.max = Math.max(1, Number(max) || 1);
    this.active = 0;
    this.queue = [];
    this.completed = 0;
    this.failed = 0;
  }

  get pending() { return this.queue.length; }

  stats() { return { active: this.active, pending: this.queue.length, max: this.max, completed: this.completed, failed: this.failed }; }

  async run(task) {
    if (this.active >= this.max) {
      await new Promise((resolve, reject) => this.queue.push({ resolve, reject }));
    }
    this.active += 1;
    try {
      const result = await task();
      this.completed += 1;
      return result;
    } catch (err) {
      this.failed += 1;
      throw err;
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next.resolve();
    }
  }
}

module.exports = { ConcurrencyLimiter, computeDelay, defaultShouldRetry, sleep, withRetry };
