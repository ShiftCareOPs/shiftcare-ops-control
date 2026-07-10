/**
 * Resilience wrapper around the pg store: when Postgres is unreachable the
 * service keeps working — sessions/messages/audit are held in an in-memory
 * store instead (and are NOT saved; the UI shows a banner). A timer retries
 * the DB and flips back to pg persistence when it recovers.
 *
 * Data written while degraded stays in memory only; it is not migrated to
 * Postgres on reconnect (the banner is honest about this).
 */

'use strict';

const { createMemoryStore } = require('./store');

const METHODS = [
  'createSession', 'listSessions', 'getSession', 'setSdkSessionId', 'setTitle',
  'addMessage', 'listMessages', 'addAudit', 'listAudit',
  'createApproval', 'decideApproval', 'getApproval', 'listApprovals',
];

function createResilientStore({ pgStore, retryIntervalMs = 30_000, log = console }) {
  const memory = createMemoryStore();
  let mode = 'pg'; // 'pg' | 'degraded'
  let retryTimer = null;

  function degrade(err) {
    if (mode === 'degraded') return;
    mode = 'degraded';
    log.error('[ops-agent] warehouse DB unreachable — degrading to in-memory store (nothing persists):',
      err && err.message);
    scheduleRetry();
  }

  function scheduleRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      try {
        await pgStore.init(); // idempotent DDL doubles as the connectivity probe
        mode = 'pg';
        log.warn('[ops-agent] warehouse DB reconnected — persistence restored (degraded-period data stays in memory)');
      } catch {
        scheduleRetry();
      }
    }, retryIntervalMs);
    if (retryTimer.unref) retryTimer.unref();
  }

  async function call(method, args) {
    if (mode === 'pg') {
      try {
        return await pgStore[method](...args);
      } catch (err) {
        degrade(err);
      }
    }
    return memory[method](...args);
  }

  const api = {
    get kind() { return mode === 'pg' ? 'pg' : 'degraded'; },

    /** Never throws — a down DB means a degraded boot, not a failed one. */
    async init() {
      try {
        await pgStore.init();
        mode = 'pg';
      } catch (err) {
        degrade(err);
      }
    },

    /** Never throws — healthz reads dbState() afterwards. */
    async ping() {
      if (mode !== 'pg') return;
      try {
        await pgStore.ping();
      } catch (err) {
        degrade(err);
      }
    },

    dbState() { return mode === 'pg' ? 'ok' : 'down'; },
  };
  for (const m of METHODS) api[m] = (...args) => call(m, args);
  return api;
}

module.exports = { createResilientStore };
