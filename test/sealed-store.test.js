'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createMemoryStore } = require('../lib/store');
const { createSealedStore, parseMasterKey, seal, open } = require('../lib/sealed-store');

test('master key accepts exactly 32-byte base64 or hex', () => {
  const key = crypto.randomBytes(32);
  assert.deepEqual(parseMasterKey(key.toString('base64')), key);
  assert.deepEqual(parseMasterKey(key.toString('hex')), key);
  assert.equal(parseMasterKey('short'), null);
  assert.equal(parseMasterKey(crypto.randomBytes(31).toString('base64')), null);
});
test('AES-GCM uses random IVs and credential name as AAD', () => {
  const key = crypto.randomBytes(32);
  const a = seal(key, 'hubspot', 'same-secret-value');
  const b = seal(key, 'hubspot', 'same-secret-value');
  assert.notDeepEqual(a, b);
  assert.equal(open(key, 'hubspot', a), 'same-secret-value');
  assert.throws(() => open(key, 'other-name', a));
  const tampered = Buffer.from(a);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => open(key, 'hubspot', tampered));
});

test('sealed store returns metadata only and exposes no general readback method', async () => {
  const store = createMemoryStore();
  const sealed = createSealedStore({ store, masterKey: crypto.randomBytes(32).toString('base64') });
  const value = 'secret-value-never-in-metadata';
  const meta = await sealed.put('hubspot_token', value, 'paul@shiftcare.com');
  assert.equal('sealed' in meta, false);
  assert.equal(JSON.stringify(meta).includes(value), false);
  const list = await sealed.list();
  assert.equal('sealed' in list[0], false);
  assert.equal(JSON.stringify(list).includes(value), false);
  assert.equal(await sealed.openValue('hubspot_token'), value, 'server-only consumer can decrypt');
  assert.deepEqual(Object.keys(sealed).sort(), ['enabled', 'exists', 'list', 'openValue', 'put', 'remove', 'validName'].sort());
});

test('invalid or absent key disables writes', async () => {
  const sealed = createSealedStore({ store: createMemoryStore(), masterKey: '' });
  assert.equal(sealed.enabled, false);
  await assert.rejects(() => sealed.put('x', 'value-long-enough', 'a@shiftcare.com'), /not configured/);
});
