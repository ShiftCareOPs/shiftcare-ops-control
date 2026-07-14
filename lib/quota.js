/**
 * Per-user daily token quota over the oa_spend_log table.
 *
 * Quota counts all billed token classes (ordinary input/output plus cache
 * creation/read) per UTC day. Enforcement is at turn start; the HTTP layer
 * permits only one running turn per user, so overshoot is at most one turn.
 */

'use strict';

function utcDayStart(now = new Date()) {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function nextUtcMidnight(now = new Date()) {
  const d = utcDayStart(now);
  d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

function tokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(2_147_483_647, Math.floor(n));
}

function createQuota({ store, dailyTokenQuota }) {
  const limit = Math.max(1, Number(dailyTokenQuota) || 500_000);

  return {
    limit,

    async usage(email, now = new Date()) {
      const totals = await store.spendSince(email, utcDayStart(now));
      const inputTokens = tokenCount(totals.inputTokens);
      const outputTokens = tokenCount(totals.outputTokens);
      const cacheCreationTokens = tokenCount(totals.cacheCreationTokens);
      const cacheReadTokens = tokenCount(totals.cacheReadTokens);
      const used = inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens;
      return {
        limit,
        used,
        inputTokens,
        outputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        remaining: Math.max(0, limit - used),
        resetsAt: nextUtcMidnight(now).toISOString(),
      };
    },

    async check(email, now = new Date()) {
      const u = await this.usage(email, now);
      return { allowed: u.used < u.limit, ...u };
    },

    /** Record one Anthropic response's usage block. */
    async record({ email, model, usage, sessionId }) {
      const u = usage || {};
      return store.addSpend({
        actorEmail: email,
        model,
        inputTokens: tokenCount(u.input_tokens),
        outputTokens: tokenCount(u.output_tokens),
        cacheCreationTokens: tokenCount(u.cache_creation_input_tokens),
        cacheReadTokens: tokenCount(u.cache_read_input_tokens),
        sessionId,
      });
    },
  };
}

module.exports = { createQuota, utcDayStart, nextUtcMidnight, tokenCount };
