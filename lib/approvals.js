/**
 * Approval manager: holds pending canUseTool promises while a human decides.
 *
 * The in-memory pending map is AUTHORITATIVE for resolution — store rows are
 * persistence/audit. That is what makes approvals work identically in
 * degraded (in-memory store) mode: the promise lives here, not in Postgres.
 *
 *   request({sessionId, tool, input, commandText, requestedBy})
 *     -> { row, promise }   promise resolves {status, decidedBy}
 *   decide(id, 'approved'|'denied', decidedBy) -> row | null (not pending)
 *
 * Undecided requests expire after timeoutMs (status 'expired', auto-deny).
 */

'use strict';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function createApprovalManager({ store, timeoutMs = DEFAULT_TIMEOUT_MS, log = console }) {
  const pending = new Map(); // id -> { resolve, timer, row }

  async function request({ sessionId, tool, input, commandText, requestedBy = 'agent' }) {
    const row = await store.createApproval({
      sessionId,
      tool,
      input,
      commandText,
      requestedBy,
    });

    let resolveFn;
    const promise = new Promise(resolve => { resolveFn = resolve; });

    const timer = setTimeout(() => {
      finish(row.id, 'expired', null).catch(err =>
        log.error('[ops-agent] approval expiry failed:', err && err.message));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    pending.set(row.id, { resolve: resolveFn, timer, row });
    return { row, promise };
  }

  /** Shared terminal transition; the pending map is checked first so a
   *  race (decide vs expiry) resolves exactly once. */
  async function finish(id, status, decidedBy) {
    const p = pending.get(id);
    if (!p) return null;
    pending.delete(id);
    clearTimeout(p.timer);

    let row = null;
    try {
      row = await store.decideApproval(id, { status, decidedBy });
    } catch (err) {
      log.error('[ops-agent] approval persistence failed (decision still applied):', err && err.message);
    }
    if (!row) row = { ...p.row, status, decided_by: decidedBy, decided_at: new Date() };

    p.resolve({ status, decidedBy: decidedBy || null, row });
    return row;
  }

  return {
    request,
    decide(id, status, decidedBy) {
      if (status !== 'approved' && status !== 'denied') {
        return Promise.reject(new Error(`invalid approval status: ${status}`));
      }
      return finish(id, status, decidedBy);
    },
    isPending(id) { return pending.has(id); },
    pendingCount() { return pending.size; },
  };
}

module.exports = { createApprovalManager, DEFAULT_TIMEOUT_MS };
