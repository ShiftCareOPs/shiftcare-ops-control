'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'init.sql'), 'utf8');

test('schema creates every Phase A persistence table idempotently', () => {
  for (const table of [
    'oa_users', 'oa_audit_log', 'oa_confirmations', 'oa_credentials',
    'oa_spend_log', 'oa_runbooks', 'oa_chat_sessions', 'oa_chat_messages',
  ]) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
  }
});
test('database enforces append-only audit with an UPDATE/DELETE trigger', () => {
  assert.match(schema, /CREATE OR REPLACE FUNCTION oa_audit_log_immutable/);
  assert.match(schema, /BEFORE UPDATE OR DELETE ON oa_audit_log/);
  assert.match(schema, /RAISE EXCEPTION 'oa_audit_log is append-only'/);
});

test('database role and confirmation states are constrained', () => {
  assert.match(schema, /role IN \('member', 'team_leader', 'admin'\)/);
  assert.match(schema, /status IN \('pending', 'confirmed', 'expired', 'cancelled'\)/);
});
