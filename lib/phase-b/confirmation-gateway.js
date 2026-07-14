'use strict';

const crypto = require('crypto');
const { confirmationPhrase, snapshotParams } = require('./policy');

const DEFAULT_CONFIRMATION_TTL_MS = 10 * 60 * 1000;

function createConfirmationGateway({ store, ttlMs = DEFAULT_CONFIRMATION_TTL_MS, now = Date.now }) {
  if (!store || typeof store.createConfirmation !== 'function' ||
      typeof store.getConfirmation !== 'function' ||
      typeof store.consumeConfirmation !== 'function') {
    throw new TypeError('A Phase A-compatible confirmation store is required');
  }

  return {
    ttlMs,

    async issue({ actorEmail, action, params }) {
      const snapshot = snapshotParams(params);
      return store.createConfirmation({
        actorEmail,
        action,
        params: snapshot,
        phrase: confirmationPhrase(action, snapshot),
        ttlMs,
      });
    },

    async verify({ actorEmail, action, confirmationId, confirmationText }) {
      const row = await store.getConfirmation(String(confirmationId || ''));
      if (!row) return { ok: false, code: 'CONFIRMATION_NOT_FOUND', reason: 'Confirmation not found' };
      if (row.actor_email !== actorEmail) {
        return { ok: false, code: 'CONFIRMATION_ACTOR_MISMATCH', reason: 'Confirmation belongs to a different user' };
      }
      if (row.action !== action) {
        return { ok: false, code: 'CONFIRMATION_ACTION_MISMATCH', reason: 'Confirmation is for a different action' };
      }
      if (row.status !== 'pending') {
        return { ok: false, code: 'CONFIRMATION_REPLAYED', reason: `Confirmation is already ${row.status}` };
      }
      if (new Date(row.expires_at).getTime() <= now()) {
        return { ok: false, code: 'CONFIRMATION_EXPIRED', reason: 'Confirmation has expired' };
      }
      if (String(confirmationText || '') !== row.phrase) {
        return { ok: false, code: 'CONFIRMATION_MISMATCH', reason: 'Typed text does not match exactly' };
      }

      const consumed = await store.consumeConfirmation(row.id);
      if (!consumed) {
        return { ok: false, code: 'CONFIRMATION_REPLAYED', reason: 'Confirmation was already used or expired' };
      }
      return { ok: true, row: consumed, params: snapshotParams(consumed.params || {}) };
    },
  };
}

function createMemoryConfirmationStore({ now = Date.now, idFactory = crypto.randomUUID } = {}) {
  const rows = new Map();

  return {
    async createConfirmation({ actorEmail, action, params, phrase, ttlMs }) {
      const createdAt = now();
      const row = {
        id: idFactory(),
        actor_email: actorEmail,
        action,
        params: snapshotParams(params),
        phrase,
        status: 'pending',
        created_at: new Date(createdAt),
        expires_at: new Date(createdAt + ttlMs),
        confirmed_at: null,
      };
      rows.set(row.id, row);
      return { ...row };
    },

    async getConfirmation(id) {
      const row = rows.get(id);
      return row ? { ...row, params: snapshotParams(row.params) } : null;
    },

    async consumeConfirmation(id) {
      const row = rows.get(id);
      if (!row || row.status !== 'pending' || row.expires_at.getTime() <= now()) return null;
      row.status = 'confirmed';
      row.confirmed_at = new Date(now());
      return { ...row, params: snapshotParams(row.params) };
    },
  };
}

module.exports = {
  createConfirmationGateway,
  createMemoryConfirmationStore,
  DEFAULT_CONFIRMATION_TTL_MS,
};
