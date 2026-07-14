/**
 * Sealed credential store: write-only from the UI/API's point of view.
 *
 * Values are sealed with AES-256-GCM under CRED_MASTER_KEY, with the
 * credential NAME as additional authenticated data (a ciphertext copied onto
 * another name won't open). Layout: iv(12) || tag(16) || ciphertext.
 *
 * There is deliberately NO route that returns a plaintext — open() exists for
 * future server-side consumers (agent write-tools in later phases) only.
 * Prior art: ShiftCare I/O per-job AES-GCM creds.
 */

'use strict';

const crypto = require('crypto');

const IV_LEN = 12;
const TAG_LEN = 16;
const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;

/** Accept a 32-byte key as base64 or hex; anything else → null (store disabled). */
function parseMasterKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, 'hex');
  try {
    const b = Buffer.from(s, 'base64');
    if (b.length === 32) return b;
  } catch { /* fall through */ }
  return null;
}

function aadFor(name) {
  return Buffer.from(`oa-credential:${name}`, 'utf8');
}

function seal(key, name, value) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadFor(name));
  const ct = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

function open(key, name, sealed) {
  const buf = Buffer.from(sealed);
  if (buf.length < IV_LEN + TAG_LEN + 1) throw new Error('sealed blob too short');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aadFor(name));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function createSealedStore({ store, masterKey }) {
  const key = parseMasterKey(masterKey);

  return {
    enabled: !!key,

    validName(name) { return NAME_RE.test(String(name || '')); },

    async list() { return store.listCredentials(); },

    async exists(name) { return !!(await store.getCredential(name)); },

    /** Seal and store. Returns metadata only — never the value. */
    async put(name, value, actorEmail) {
      if (!key) throw new Error('credential store is not configured (CRED_MASTER_KEY missing/invalid)');
      if (!NAME_RE.test(name)) throw new Error('invalid credential name');
      if (typeof value !== 'string' || value.length === 0) throw new Error('value must be a non-empty string');
      if (value.length > 16_384) throw new Error('value too large (max 16KB)');
      return store.upsertCredential(name, seal(key, name, value), actorEmail);
    },

    async remove(name) { return store.deleteCredential(name); },

    /**
     * Server-side only accessor for future agent tools. NEVER wire this to a
     * route. Returns null when the credential doesn't exist.
     */
    async openValue(name) {
      if (!key) throw new Error('credential store is not configured');
      const row = await store.getCredential(name);
      if (!row) return null;
      return open(key, name, row.sealed);
    },
  };
}

module.exports = { createSealedStore, parseMasterKey, seal, open, NAME_RE };
