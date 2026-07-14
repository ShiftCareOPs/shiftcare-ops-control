/**
 * Pattern-based redaction: scrubs recognisable credential SHAPES out of any
 * text bound for the browser, the model, the audit trail, or logs.
 *
 * Complements lib/scrubber.js, which removes the exact VALUES of configured
 * env secrets. Compose both with buildRedactor(). Defence in depth only —
 * policy still forbids ever printing a secret.
 */

'use strict';

const PATTERNS = [
  // Anthropic API keys
  { re: /\bsk-ant-[A-Za-z0-9_-]{8,}/g, sub: '[redacted:anthropic-key]' },
  // GitHub tokens (classic + fine-grained)
  { re: /\bghp_[A-Za-z0-9]{16,}\b/g, sub: '[redacted:github-token]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, sub: '[redacted:github-token]' },
  // JWTs (three base64url segments, first one the {"alg"… header)
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, sub: '[redacted:jwt]' },
  // AWS access key ids (long-term + temporary)
  { re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, sub: '[redacted:aws-key]' },
  // postgres:// URLs with an embedded password — keep host visible, drop the password
  { re: /\b(postgres(?:ql)?:\/\/[^:/@\s]+):([^@\s]+)@/gi, sub: '$1:[redacted]@' },
];

function redactPatterns(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = text;
  for (const { re, sub } of PATTERNS) {
    out = out.replace(re, sub);
  }
  return out;
}

/** Compose env-value scrubbing (exact secrets) with pattern redaction (shapes). */
function buildRedactor(scrubEnvValues) {
  const scrub = typeof scrubEnvValues === 'function' ? scrubEnvValues : (t) => t;
  const redact = function redact(text) {
    return redactPatterns(scrub(text));
  };
  Object.defineProperty(redact, 'secretValues', {
    value: Array.isArray(scrub.secretValues) ? scrub.secretValues : [],
  });
  return redact;
}

// ---------------------------------------------------------------------------
// Streaming: a secret can arrive split across two deltas ("sk-an" + "t-api03…").
// Hold back any buffer tail that looks like the START of a secret until more
// text arrives (or flush()), so the emitted prefix can never contain the
// unredacted head of a token.
// ---------------------------------------------------------------------------

// A trailing run that begins with a trigger and hasn't hit a boundary yet.
const TRIGGER_TAIL = /(sk-ant-|ghp_|github_pat_|eyJ|AKIA|ASIA|postgres(?:ql)?:\/\/)[^\s"')\]}]*$/i;

const TRIGGER_TOKENS = ['sk-ant-', 'ghp_', 'github_pat_', 'eyJ', 'AKIA', 'ASIA', 'postgres://', 'postgresql://'];

/** Length of the longest buffer tail that is a strict prefix of a trigger token. */
function partialTriggerLength(buf) {
  let longest = 0;
  for (const tok of TRIGGER_TOKENS) {
    const max = Math.min(tok.length - 1, buf.length);
    for (let len = max; len > longest; len--) {
      if (tok.toLowerCase().startsWith(buf.slice(buf.length - len).toLowerCase())) {
        longest = len;
        break;
      }
    }
  }
  return longest;
}

/** Longest trailing substring that is a strict prefix of an exact secret. */
function partialSecretLength(buf, secrets) {
  let longest = 0;
  for (const secret of secrets || []) {
    const max = Math.min(secret.length - 1, buf.length);
    for (let len = max; len > longest; len--) {
      if (secret.startsWith(buf.slice(buf.length - len))) {
        longest = len;
        break;
      }
    }
  }
  return longest;
}

/**
 * createStreamingRedactor(redact) → { push(chunk), flush() }
 * push returns the safe-to-emit redacted text (possibly ''), flush drains the rest.
 */
function createStreamingRedactor(redact) {
  let buf = '';
  const secrets = Array.isArray(redact && redact.secretValues) ? redact.secretValues : [];
  return {
    push(chunk) {
      buf += String(chunk == null ? '' : chunk);
      let holdFrom = buf.length;
      const m = buf.match(TRIGGER_TAIL);
      if (m) holdFrom = Math.min(holdFrom, m.index);
      const partialTrigger = partialTriggerLength(buf);
      if (partialTrigger) holdFrom = Math.min(holdFrom, buf.length - partialTrigger);
      const partialSecret = partialSecretLength(buf, secrets);
      if (partialSecret) holdFrom = Math.min(holdFrom, buf.length - partialSecret);
      const emit = buf.slice(0, holdFrom);
      buf = buf.slice(holdFrom);
      return emit ? redact(emit) : '';
    },
    flush() {
      const rest = buf;
      buf = '';
      return rest ? redact(rest) : '';
    },
  };
}

module.exports = {
  redactPatterns,
  buildRedactor,
  createStreamingRedactor,
  partialSecretLength,
  PATTERNS,
};
