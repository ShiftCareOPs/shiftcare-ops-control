/**
 * Per-user sliding-window rate limiter (in-memory).
 * Bounds API spend: default 30 agent turns per user per hour, env-tunable
 * via RATE_LIMIT_TURNS_PER_HOUR.
 */

'use strict';

function createRateLimiter({ limit = 30, windowMs = 60 * 60 * 1000, now = Date.now } = {}) {
  const hits = new Map(); // key -> array of hit timestamps within the window

  return {
    /** Record + check one attempt for `key`. Blocked attempts are not recorded. */
    check(key) {
      const t = now();
      const arr = (hits.get(key) || []).filter(ts => t - ts < windowMs);
      if (arr.length >= limit) {
        hits.set(key, arr);
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil((windowMs - (t - arr[0])) / 1000)),
        };
      }
      arr.push(t);
      hits.set(key, arr);
      return { allowed: true, remaining: limit - arr.length };
    },
  };
}

function limitFromEnv(env) {
  const n = Number((env || process.env).RATE_LIMIT_TURNS_PER_HOUR);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 30;
}

module.exports = { createRateLimiter, limitFromEnv };
