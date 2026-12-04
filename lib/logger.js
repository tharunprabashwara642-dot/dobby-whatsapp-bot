'use strict';
/** Structured logger with credential redaction. */
const P = require('pino');
const { redact } = require('./security');

const REDACT_PATHS = [
  'req.headers.authorization', 'req.headers.cookie', 'headers.authorization', 'headers.cookie',
  'token', '*.token', 'apiKey', '*.apiKey', 'password', '*.password', 'secret', '*.secret',
  'cookies', '*.cookies', 'SESSION_ID', '*.SESSION_ID',
];

function createLogger(options = {}) {
  return P({
    level: process.env.LOG_LEVEL || 'info',
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    ...options,
  });
}

/** Log a plain console line with secrets scrubbed (for legacy console.log calls). */
function safeLog(...args) {
  return args.map(arg => (typeof arg === 'string' ? redact(arg) : arg));
}

module.exports = { createLogger, safeLog, redact };
