/**
 * Persistence for sessions / messages / audit rows.
 *
 * Two implementations behind one interface:
 *   - createPgStore(pool)   — production (warehouse Postgres, oa_* tables)
 *   - createMemoryStore()   — local dev without a DB, and unit tests
 *
 * oa_audit is append-only from the app's perspective: the store exposes no
 * update/delete for it.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createPgStore(pool) {
  return {
    kind: 'pg',

    async init() {
      const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'init.sql'), 'utf8');
      await pool.query(sql);
    },

    async ping() {
      await pool.query('SELECT 1');
    },

    dbState() { return 'ok'; },

    async createSession({ title, createdBy }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_sessions (title, created_by) VALUES ($1, $2) RETURNING *`,
        [title || 'New session', createdBy]
      );
      return rows[0];
    },

    async listSessions() {
      const { rows } = await pool.query(
        `SELECT s.*,
                (SELECT max(m.created_at) FROM oa_messages m WHERE m.session_id = s.id) AS last_message_at
           FROM oa_sessions s
          ORDER BY coalesce((SELECT max(m.created_at) FROM oa_messages m WHERE m.session_id = s.id), s.created_at) DESC
          LIMIT 200`
      );
      return rows;
    },

    async getSession(id) {
      const { rows } = await pool.query(`SELECT * FROM oa_sessions WHERE id = $1`, [id]);
      return rows[0] || null;
    },

    async setSdkSessionId(id, sdkSessionId) {
      await pool.query(`UPDATE oa_sessions SET sdk_session_id = $2 WHERE id = $1`, [id, sdkSessionId]);
    },

    async setTitle(id, title) {
      await pool.query(`UPDATE oa_sessions SET title = $2 WHERE id = $1`, [id, title]);
    },

    async addMessage({ sessionId, role, content }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_messages (session_id, role, content) VALUES ($1, $2, $3) RETURNING *`,
        [sessionId, role, content]
      );
      return rows[0];
    },

    async listMessages(sessionId) {
      const { rows } = await pool.query(
        `SELECT * FROM oa_messages WHERE session_id = $1 ORDER BY created_at, id`,
        [sessionId]
      );
      return rows;
    },

    async addAudit({ sessionId, tool, inputSummary }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_audit (session_id, tool, input_summary) VALUES ($1, $2, $3) RETURNING *`,
        [sessionId, tool, inputSummary || '']
      );
      return rows[0];
    },

    async listAudit(sessionId) {
      const { rows } = await pool.query(
        `SELECT * FROM oa_audit WHERE session_id = $1 ORDER BY created_at, id`,
        [sessionId]
      );
      return rows;
    },

    async createApproval({ sessionId, tool, input, commandText, requestedBy }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_approvals (session_id, tool, input, command_text, requested_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [sessionId, tool, JSON.stringify(input || {}), commandText || '', requestedBy || 'agent']
      );
      return rows[0];
    },

    // Guarded transition: only a pending row can be decided (returns null
    // otherwise), so double-clicks and decide-vs-expiry races are safe.
    async decideApproval(id, { status, decidedBy }) {
      const { rows } = await pool.query(
        `UPDATE oa_approvals
            SET status = $2, decided_by = $3, decided_at = now()
          WHERE id = $1 AND status = 'pending'
          RETURNING *`,
        [id, status, decidedBy || null]
      );
      return rows[0] || null;
    },

    async getApproval(id) {
      const { rows } = await pool.query(`SELECT * FROM oa_approvals WHERE id = $1`, [id]);
      return rows[0] || null;
    },

    async listApprovals(sessionId) {
      const { rows } = await pool.query(
        `SELECT * FROM oa_approvals WHERE session_id = $1 ORDER BY created_at, id`,
        [sessionId]
      );
      return rows;
    },
  };
}

function createMemoryStore() {
  const sessions = new Map();
  const messages = [];
  const audit = [];
  const approvals = new Map();
  let seq = 0;

  return {
    kind: 'memory',
    async init() {},
    async ping() {},
    dbState() { return 'memory'; },

    async createSession({ title, createdBy }) {
      const row = {
        id: crypto.randomUUID(),
        title: title || 'New session',
        created_by: createdBy,
        sdk_session_id: null,
        created_at: new Date(),
      };
      sessions.set(row.id, row);
      return { ...row };
    },

    async listSessions() {
      const lastAt = (id) => {
        const ms = messages.filter(m => m.session_id === id);
        return ms.length ? ms[ms.length - 1].created_at : null;
      };
      return [...sessions.values()]
        .map(s => ({ ...s, last_message_at: lastAt(s.id) }))
        .sort((a, b) => (b.last_message_at || b.created_at) - (a.last_message_at || a.created_at));
    },

    async getSession(id) {
      const s = sessions.get(id);
      return s ? { ...s } : null;
    },

    async setSdkSessionId(id, sdkSessionId) {
      const s = sessions.get(id);
      if (s) s.sdk_session_id = sdkSessionId;
    },

    async setTitle(id, title) {
      const s = sessions.get(id);
      if (s) s.title = title;
    },

    async addMessage({ sessionId, role, content }) {
      const row = { id: ++seq, session_id: sessionId, role, content, created_at: new Date() };
      messages.push(row);
      return { ...row };
    },

    async listMessages(sessionId) {
      return messages.filter(m => m.session_id === sessionId).map(m => ({ ...m }));
    },

    async addAudit({ sessionId, tool, inputSummary }) {
      const row = { id: ++seq, session_id: sessionId, tool, input_summary: inputSummary || '', created_at: new Date() };
      audit.push(row);
      return { ...row };
    },

    async listAudit(sessionId) {
      return audit.filter(a => a.session_id === sessionId).map(a => ({ ...a }));
    },

    async createApproval({ sessionId, tool, input, commandText, requestedBy }) {
      const row = {
        id: crypto.randomUUID(),
        session_id: sessionId,
        tool,
        input: input || {},
        command_text: commandText || '',
        requested_by: requestedBy || 'agent',
        status: 'pending',
        decided_by: null,
        decided_at: null,
        created_at: new Date(),
      };
      approvals.set(row.id, row);
      return { ...row };
    },

    async decideApproval(id, { status, decidedBy }) {
      const row = approvals.get(id);
      if (!row || row.status !== 'pending') return null;
      row.status = status;
      row.decided_by = decidedBy || null;
      row.decided_at = new Date();
      return { ...row };
    },

    async getApproval(id) {
      const row = approvals.get(id);
      return row ? { ...row } : null;
    },

    async listApprovals(sessionId) {
      return [...approvals.values()]
        .filter(a => a.session_id === sessionId)
        .sort((a, b) => a.created_at - b.created_at)
        .map(a => ({ ...a }));
    },
  };
}

module.exports = { createPgStore, createMemoryStore };
