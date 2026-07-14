/**
 * Typed-confirmation gate: a sensitive action returns a challenge phrase the
 * user must type back exactly. The confirmed action then executes with the
 * params SNAPSHOT taken at challenge time (so the payload can't be swapped
 * between challenge and confirmation). Every challenge, rejection, and
 * confirmation is recorded in the audit trail.
 *
 * Later phases point their write-actions at this same framework.
 */

'use strict';

const crypto = require('crypto');

const DEFAULT_TTL_MS = 10 * 60 * 1000;

// Unambiguous alphabet — no 0/O/1/I/l.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function randomCode(len = 4) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function phraseFor(action) {
  const slug = String(action || 'action').toLowerCase().replace(/[^a-z0-9.-]+/g, '-').slice(0, 40);
  return `confirm ${slug} ${randomCode()}`;
}

function createConfirmations({ store, audit, ttlMs = DEFAULT_TTL_MS }) {
  return {
    ttlMs,

    /** Create a challenge for {actor, action, params}. Returns the stored row. */
    async challenge(actorEmail, action, params) {
      const row = await store.createConfirmation({
        actorEmail, action, params: params || {}, phrase: phraseFor(action), ttlMs,
      });
      await audit.record({
        actorEmail, action: 'confirm.challenged', params: { ...(params || {}), action, confirmationId: row.id },
      });
      return row;
    },

    /**
     * Verify a typed confirmation. Returns {ok:true, params} with the params
     * snapshot from challenge time, or {ok:false, reason}.
     */
    async verify({ actorEmail, action, confirmationId, confirmationText }) {
      const fail = async (reason) => {
        await audit.record({
          actorEmail, action: 'confirm.rejected',
          params: { action, confirmationId },
          confirmationText, error: reason,
        });
        return { ok: false, reason };
      };

      if (!UUID_RE.test(String(confirmationId || ''))) return fail('confirmation not found');
      const row = await store.getConfirmation(String(confirmationId));
      if (!row) return fail('confirmation not found');
      if (row.actor_email !== actorEmail) return fail('confirmation belongs to a different user');
      if (row.action !== action) return fail('confirmation is for a different action');
      if (row.status !== 'pending') return fail(`confirmation is already ${row.status}`);
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        await store.expireConfirmation(row.id);
        return fail('confirmation has expired — request a new one');
      }
      if (String(confirmationText || '') !== row.phrase) return fail('typed text does not match the challenge phrase exactly');

      const consumed = await store.consumeConfirmation(row.id);
      if (!consumed) {
        await store.expireConfirmation(row.id);
        return fail('confirmation was already used or expired');
      }

      await audit.record({
        actorEmail, action: 'confirm.accepted',
        params: { action, confirmationId: row.id },
        confirmationText,
      });
      return { ok: true, params: consumed.params || {} };
    },
  };
}

/**
 * Express-route helper. Without confirmationId in the body → respond
 * 428 Precondition Required with the challenge. With one → verify, then run
 * onConfirmed(storedParams). Returns whatever onConfirmed returns.
 */
async function withTypedConfirmation({ confirmations, req, res, action, params, onConfirmed }) {
  const actorEmail = req.user.email;
  const { confirmationId, confirmationText } = req.body || {};

  if (!confirmationId) {
    const row = await confirmations.challenge(actorEmail, action, params);
    res.status(428).json({
      confirmationRequired: {
        id: row.id,
        action,
        phrase: row.phrase,
        expiresAt: row.expires_at,
        message: `Type the phrase back exactly to proceed: "${row.phrase}"`,
      },
    });
    return undefined;
  }

  const verdict = await confirmations.verify({ actorEmail, action, confirmationId, confirmationText });
  if (!verdict.ok) {
    res.status(403).json({ error: `Confirmation failed: ${verdict.reason}` });
    return undefined;
  }
  return onConfirmed(verdict.params);
}

module.exports = { createConfirmations, withTypedConfirmation, phraseFor, DEFAULT_TTL_MS, UUID_RE };
