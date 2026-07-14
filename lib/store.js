/**
 * Persistence for the ops console: users/roles, append-only audit, typed
 * confirmations, sealed credentials, token spend, runbooks, chat history.
 *
 * Two implementations behind one interface:
 *   - createPgStore(pool)  — production (the ops project's own Postgres)
 *   - createMemoryStore()  — unit tests and DB-less local dev
 *
 * oa_audit_log is append-only: the store exposes no update/delete for it and
 * the pg schema enforces it with a trigger.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function tokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(2_147_483_647, Math.floor(n));
}

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createPgStore(pool) {
  return {
    kind: 'pg',

    async init() {
      const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'init.sql'), 'utf8');
      await pool.query(sql);
    },

    async ping() { await pool.query('SELECT 1'); },
    dbState() { return 'ok'; },

    // ----- users / roles -----

    async upsertUser({ email, name, role }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_users (email, name, role, last_login_at)
         VALUES ($1, $2, coalesce($3, 'member'), now())
         ON CONFLICT (email) DO UPDATE SET
           name = EXCLUDED.name,
           role = coalesce($3, oa_users.role),
           last_login_at = now(),
           updated_at = now()
         RETURNING *`,
        [email.toLowerCase(), name || '', role || null]
      );
      return rows[0];
    },

    async getUser(email) {
      const { rows } = await pool.query(`SELECT * FROM oa_users WHERE email = $1`, [email.toLowerCase()]);
      return rows[0] || null;
    },

    async listUsers() {
      const { rows } = await pool.query(`SELECT * FROM oa_users ORDER BY email`);
      return rows;
    },

    async setUserRole(email, role) {
      const { rows } = await pool.query(
        `UPDATE oa_users SET role = $2, updated_at = now() WHERE email = $1 RETURNING *`,
        [email.toLowerCase(), role]
      );
      return rows[0] || null;
    },

    // ----- audit (append-only) -----

    async addAudit({ actorEmail, action, params, confirmationText, result, error }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_audit_log (actor_email, action, params, confirmation_text, result, error)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [actorEmail, action, params == null ? null : JSON.stringify(params),
         confirmationText || null, result || null, error || null]
      );
      return rows[0];
    },

    async listAudit({ actor, action, beforeId, limit } = {}) {
      const where = [];
      const args = [];
      if (actor) { args.push(actor.toLowerCase()); where.push(`actor_email = $${args.length}`); }
      if (action) { args.push(`${action}%`); where.push(`action LIKE $${args.length}`); }
      if (beforeId) { args.push(beforeId); where.push(`id < $${args.length}`); }
      args.push(Math.max(1, Math.min(Number(limit) || 100, 200)));
      const sql = `SELECT * FROM oa_audit_log
                   ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                   ORDER BY id DESC LIMIT $${args.length}`;
      const { rows } = await pool.query(sql, args);
      return rows;
    },

    // ----- typed confirmations -----

    async createConfirmation({ actorEmail, action, params, phrase, ttlMs }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_confirmations (actor_email, action, params, phrase, expires_at)
         VALUES ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval)
         RETURNING *`,
        [actorEmail, action, JSON.stringify(params || {}), phrase, String(ttlMs)]
      );
      return rows[0];
    },

    async getConfirmation(id) {
      const { rows } = await pool.query(`SELECT * FROM oa_confirmations WHERE id = $1`, [id]);
      return rows[0] || null;
    },

    // Race-safe: only a pending, unexpired row can be consumed, exactly once.
    async consumeConfirmation(id) {
      const { rows } = await pool.query(
        `UPDATE oa_confirmations
            SET status = 'confirmed', confirmed_at = now()
          WHERE id = $1 AND status = 'pending' AND expires_at > now()
          RETURNING *`,
        [id]
      );
      return rows[0] || null;
    },

    async expireConfirmation(id) {
      const { rows } = await pool.query(
        `UPDATE oa_confirmations
            SET status = 'expired'
          WHERE id = $1 AND status = 'pending' AND expires_at <= now()
          RETURNING *`,
        [id]
      );
      return rows[0] || null;
    },

    // ----- sealed credentials -----

    async upsertCredential(name, sealed, actorEmail) {
      const { rows } = await pool.query(
        `INSERT INTO oa_credentials (name, sealed, created_by, updated_by)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (name) DO UPDATE SET
           sealed = EXCLUDED.sealed,
           version = oa_credentials.version + 1,
           updated_by = $3,
           updated_at = now()
         RETURNING name, version, created_by, updated_by, created_at, updated_at`,
        [name, sealed, actorEmail]
      );
      return { ...rows[0], created: rows[0].version === 1 };
    },

    async getCredential(name) {
      const { rows } = await pool.query(`SELECT * FROM oa_credentials WHERE name = $1`, [name]);
      return rows[0] || null;
    },

    // Listing NEVER includes the sealed bytes.
    async listCredentials() {
      const { rows } = await pool.query(
        `SELECT name, version, created_by, updated_by, created_at, updated_at
           FROM oa_credentials ORDER BY name`
      );
      return rows;
    },

    async deleteCredential(name) {
      const { rowCount } = await pool.query(`DELETE FROM oa_credentials WHERE name = $1`, [name]);
      return rowCount > 0;
    },

    // ----- token spend -----

    async addSpend({ actorEmail, model, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, sessionId }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_spend_log (actor_email, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, session_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
         [actorEmail, model || '', tokenCount(inputTokens), tokenCount(outputTokens),
          tokenCount(cacheCreationTokens), tokenCount(cacheReadTokens), sessionId || null]
      );
      return rows[0];
    },

    async spendSince(actorEmail, sinceTs) {
      const { rows } = await pool.query(
        `SELECT coalesce(sum(input_tokens), 0)::bigint AS input,
                coalesce(sum(output_tokens), 0)::bigint AS output,
                coalesce(sum(cache_creation_tokens), 0)::bigint AS cache_creation,
                coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read
           FROM oa_spend_log WHERE actor_email = $1 AND ts >= $2`,
        [actorEmail, sinceTs]
      );
      return {
        inputTokens: Number(rows[0].input),
        outputTokens: Number(rows[0].output),
        cacheCreationTokens: Number(rows[0].cache_creation),
        cacheReadTokens: Number(rows[0].cache_read),
      };
    },

    // ----- runbooks -----

    async listRunbooks() {
      const { rows } = await pool.query(
        `SELECT slug, title, updated_by, created_at, updated_at, length(content_md) AS content_length
           FROM oa_runbooks ORDER BY slug`
      );
      return rows;
    },

    async getRunbook(slug) {
      const { rows } = await pool.query(`SELECT * FROM oa_runbooks WHERE slug = $1`, [slug]);
      return rows[0] || null;
    },

    async upsertRunbook({ slug, title, contentMd, actorEmail }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_runbooks (slug, title, content_md, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (slug) DO UPDATE SET
           title = EXCLUDED.title,
           content_md = EXCLUDED.content_md,
           updated_by = $4,
           updated_at = now()
         RETURNING *`,
        [slug, title || slug, contentMd || '', actorEmail]
      );
      return rows[0];
    },

    // ----- chat -----

    async createChatSession({ ownerEmail, title }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_chat_sessions (owner_email, title) VALUES ($1, $2) RETURNING *`,
        [ownerEmail, title || 'New session']
      );
      return rows[0];
    },

    async listChatSessions(ownerEmail) {
      const { rows } = await pool.query(
        `SELECT s.*,
                (SELECT max(m.created_at) FROM oa_chat_messages m WHERE m.session_id = s.id) AS last_message_at
           FROM oa_chat_sessions s
          WHERE s.owner_email = $1
          ORDER BY coalesce((SELECT max(m.created_at) FROM oa_chat_messages m WHERE m.session_id = s.id), s.created_at) DESC
          LIMIT 100`,
        [ownerEmail]
      );
      return rows;
    },

    async getChatSession(id) {
      const { rows } = await pool.query(`SELECT * FROM oa_chat_sessions WHERE id = $1`, [id]);
      return rows[0] || null;
    },

    async setChatTitle(id, title) {
      await pool.query(`UPDATE oa_chat_sessions SET title = $2 WHERE id = $1`, [id, title]);
    },

    async addChatMessage({ sessionId, role, content }) {
      const { rows } = await pool.query(
        `INSERT INTO oa_chat_messages (session_id, role, content) VALUES ($1, $2, $3) RETURNING *`,
        [sessionId, role, content]
      );
      return rows[0];
    },

    async listChatMessages(sessionId) {
      const { rows } = await pool.query(
        `SELECT * FROM oa_chat_messages WHERE session_id = $1 ORDER BY created_at, id`,
        [sessionId]
      );
      return rows;
    },
  };
}

// ---------------------------------------------------------------------------

function createMemoryStore() {
  const users = new Map();
  const audit = [];
  const confirmations = new Map();
  const credentials = new Map();
  const spend = [];
  const runbooks = new Map();
  const chatSessions = new Map();
  const chatMessages = [];
  let seq = 0;

  return {
    kind: 'memory',
    async init() {},
    async ping() {},
    dbState() { return 'memory'; },

    async upsertUser({ email, name, role }) {
      const key = email.toLowerCase();
      const now = new Date();
      const existing = users.get(key);
      const row = {
        email: key,
        name: name || (existing ? existing.name : ''),
        role: role || (existing ? existing.role : 'member'),
        created_at: existing ? existing.created_at : now,
        updated_at: now,
        last_login_at: now,
      };
      users.set(key, row);
      return { ...row };
    },

    async getUser(email) {
      const u = users.get(email.toLowerCase());
      return u ? { ...u } : null;
    },

    async listUsers() {
      return [...users.values()].sort((a, b) => a.email.localeCompare(b.email)).map(u => ({ ...u }));
    },

    async setUserRole(email, role) {
      const u = users.get(email.toLowerCase());
      if (!u) return null;
      u.role = role;
      u.updated_at = new Date();
      return { ...u };
    },

    async addAudit({ actorEmail, action, params, confirmationText, result, error }) {
      const row = {
        id: ++seq,
        ts: new Date(),
        actor_email: actorEmail,
        action,
        params: params == null ? null : JSON.parse(JSON.stringify(params)),
        confirmation_text: confirmationText || null,
        result: result || null,
        error: error || null,
      };
      audit.push(row);
      return { ...row };
    },

    async listAudit({ actor, action, beforeId, limit } = {}) {
      let rows = [...audit];
      if (actor) rows = rows.filter(r => r.actor_email === actor.toLowerCase());
      if (action) rows = rows.filter(r => String(r.action).startsWith(action));
      if (beforeId) rows = rows.filter(r => r.id < beforeId);
      rows.sort((a, b) => b.id - a.id);
      return rows.slice(0, Math.min(Number(limit) || 100, 200)).map(r => ({ ...r }));
    },

    async createConfirmation({ actorEmail, action, params, phrase, ttlMs }) {
      const now = Date.now();
      const row = {
        id: crypto.randomUUID(),
        actor_email: actorEmail,
        action,
        params: cloneJson(params || {}),
        phrase,
        status: 'pending',
        created_at: new Date(now),
        expires_at: new Date(now + ttlMs),
        confirmed_at: null,
      };
      confirmations.set(row.id, row);
      return { ...row, params: cloneJson(row.params) };
    },

    async getConfirmation(id) {
      const c = confirmations.get(id);
      return c ? { ...c, params: cloneJson(c.params) } : null;
    },

    async consumeConfirmation(id) {
      const c = confirmations.get(id);
      if (!c || c.status !== 'pending' || c.expires_at.getTime() <= Date.now()) return null;
      c.status = 'confirmed';
      c.confirmed_at = new Date();
      return { ...c, params: cloneJson(c.params) };
    },

    async expireConfirmation(id) {
      const c = confirmations.get(id);
      if (!c || c.status !== 'pending' || c.expires_at.getTime() > Date.now()) return null;
      c.status = 'expired';
      return { ...c, params: cloneJson(c.params) };
    },

    async upsertCredential(name, sealed, actorEmail) {
      const existing = credentials.get(name);
      const now = new Date();
      const row = {
        name,
        sealed: Buffer.from(sealed),
        version: existing ? existing.version + 1 : 1,
        created_by: existing ? existing.created_by : actorEmail,
        updated_by: actorEmail,
        created_at: existing ? existing.created_at : now,
        updated_at: now,
      };
      credentials.set(name, row);
      const { sealed: _omit, ...meta } = row;
      return { ...meta, created: row.version === 1 };
    },

    async getCredential(name) {
      const c = credentials.get(name);
      return c ? { ...c, sealed: Buffer.from(c.sealed) } : null;
    },

    async listCredentials() {
      return [...credentials.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ sealed, ...meta }) => ({ ...meta }));
    },

    async deleteCredential(name) {
      return credentials.delete(name);
    },

    async addSpend({ actorEmail, model, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, sessionId }) {
      const row = {
        id: ++seq,
        ts: new Date(),
        actor_email: actorEmail,
        model: model || '',
        input_tokens: tokenCount(inputTokens),
        output_tokens: tokenCount(outputTokens),
        cache_creation_tokens: tokenCount(cacheCreationTokens),
        cache_read_tokens: tokenCount(cacheReadTokens),
        session_id: sessionId || null,
      };
      spend.push(row);
      return { ...row };
    },

    async spendSince(actorEmail, sinceTs) {
      const since = new Date(sinceTs).getTime();
      let inputTokens = 0, outputTokens = 0, cacheCreationTokens = 0, cacheReadTokens = 0;
      for (const r of spend) {
        if (r.actor_email === actorEmail && r.ts.getTime() >= since) {
          inputTokens += r.input_tokens;
          outputTokens += r.output_tokens;
          cacheCreationTokens += r.cache_creation_tokens;
          cacheReadTokens += r.cache_read_tokens;
        }
      }
      return { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens };
    },

    async listRunbooks() {
      return [...runbooks.values()]
        .sort((a, b) => a.slug.localeCompare(b.slug))
        .map(r => ({
          slug: r.slug, title: r.title, updated_by: r.updated_by,
          created_at: r.created_at, updated_at: r.updated_at,
          content_length: r.content_md.length,
        }));
    },

    async getRunbook(slug) {
      const r = runbooks.get(slug);
      return r ? { ...r } : null;
    },

    async upsertRunbook({ slug, title, contentMd, actorEmail }) {
      const existing = runbooks.get(slug);
      const now = new Date();
      const row = {
        slug,
        title: title || slug,
        content_md: contentMd || '',
        updated_by: actorEmail,
        created_at: existing ? existing.created_at : now,
        updated_at: now,
      };
      runbooks.set(slug, row);
      return { ...row };
    },

    async createChatSession({ ownerEmail, title }) {
      const row = {
        id: crypto.randomUUID(),
        owner_email: ownerEmail,
        title: title || 'New session',
        created_at: new Date(),
      };
      chatSessions.set(row.id, row);
      return { ...row };
    },

    async listChatSessions(ownerEmail) {
      const lastAt = (id) => {
        const ms = chatMessages.filter(m => m.session_id === id);
        return ms.length ? ms[ms.length - 1].created_at : null;
      };
      return [...chatSessions.values()]
        .filter(s => s.owner_email === ownerEmail)
        .map(s => ({ ...s, last_message_at: lastAt(s.id) }))
        .sort((a, b) => (b.last_message_at || b.created_at) - (a.last_message_at || a.created_at));
    },

    async getChatSession(id) {
      const s = chatSessions.get(id);
      return s ? { ...s } : null;
    },

    async setChatTitle(id, title) {
      const s = chatSessions.get(id);
      if (s) s.title = title;
    },

    async addChatMessage({ sessionId, role, content }) {
      const row = { id: ++seq, session_id: sessionId, role, content, created_at: new Date() };
      chatMessages.push(row);
      return { ...row };
    },

    async listChatMessages(sessionId) {
      return chatMessages.filter(m => m.session_id === sessionId).map(m => ({ ...m }));
    },
  };
}

module.exports = { createPgStore, createMemoryStore };
