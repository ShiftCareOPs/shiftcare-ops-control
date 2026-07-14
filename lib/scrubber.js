/**
 * Secret scrubber: strips the exact values of secret-bearing env vars out of
 * any text before it is streamed to the browser or persisted as a message.
 *
 * Defence-in-depth only — the system prompt also forbids echoing secrets.
 */

'use strict';

// Env var NAMES considered secret-bearing. Matched case-insensitively as
// substrings, so HUBSPOT_TOKEN, CHARTMOGUL_API_KEY, MIXPANEL_API_SECRET,
// SESSION_SECRET, DATABASE_URL etc. are all caught.
const SECRET_NAME_RE = /(TOKEN|SECRET|KEY|PASSWORD|DATABASE_URL)/i;

// Values shorter than this are ignored: redacting e.g. "test" would mangle
// ordinary prose far more than it would protect anything.
const MIN_SECRET_LENGTH = 8;

/**
 * Collect the secret VALUES present in an env object.
 * For URL-shaped values (postgres://user:pass@host/db) the embedded password
 * is extracted and scrubbed as its own value too.
 */
function collectSecretValues(env) {
  const values = new Set();
  for (const [name, value] of Object.entries(env || {})) {
    if (!SECRET_NAME_RE.test(name)) continue;
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) continue;
    values.add(value);
    const m = value.match(/^[a-z][a-z0-9+.-]*:\/\/[^:/@\s]+:([^@\s]+)@/i);
    if (m && m[1].length >= MIN_SECRET_LENGTH) values.add(decodeURIComponentSafe(m[1]));
  }
  // Longest first so substrings of other secrets don't leave fragments behind.
  return [...values].sort((a, b) => b.length - a.length);
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Build a scrub(text) function for a list of secret values.
 * Literal (non-regex) replacement of every occurrence with [redacted].
 */
function buildScrubber(secretValues) {
  const secrets = [...new Set((secretValues || [])
    .filter(v => typeof v === 'string' && v.length >= MIN_SECRET_LENGTH))]
    .sort((a, b) => b.length - a.length);
  const scrub = function scrub(text) {
    if (typeof text !== 'string' || text.length === 0) return text;
    let out = text;
    for (const secret of secrets) {
      out = out.replaceAll(secret, '[redacted]');
    }
    return out;
  };
  // The streaming redactor needs the literal values so it can retain a
  // partial value at a chunk boundary. Keep this non-enumerable to avoid
  // accidental logging/serialization of the configured secrets.
  Object.defineProperty(scrub, 'secretValues', { value: secrets });
  return scrub;
}

function buildScrubberFromEnv(env) {
  return buildScrubber(collectSecretValues(env || process.env));
}

module.exports = { collectSecretValues, buildScrubber, buildScrubberFromEnv, MIN_SECRET_LENGTH };
