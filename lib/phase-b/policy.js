'use strict';

const crypto = require('crypto');
const { PhaseBError } = require('./errors');

const ROLES = Object.freeze(['member', 'team_leader', 'admin']);
const SENSITIVE_INPUT_KEY = /(?:authorization|cookie|credential|password|private.?key|api.?key|access.?key|secret|token)/i;

const MUTATION_POLICIES = Object.freeze({
  'sync.run': Object.freeze({ minRole: 'team_leader', adapter: 'sync.run', idempotency: 'supported' }),
  'sync.cancel': Object.freeze({ minRole: 'team_leader', adapter: 'sync.cancel', idempotency: 'supported' }),
  'sync.retry': Object.freeze({ minRole: 'team_leader', adapter: 'sync.retry', idempotency: 'supported' }),
  'account.resync': Object.freeze({ minRole: 'team_leader', adapter: 'sync.resyncAccount', idempotency: 'supported' }),
  'config.update': Object.freeze({ minRole: 'admin', adapter: 'config.update', idempotency: 'supported' }),
  deploy: Object.freeze({ minRole: 'admin', adapter: 'deploy.deploy', deployLike: true, stagingFirst: true }),
  rollback: Object.freeze({ minRole: 'admin', adapter: 'deploy.rollback', deployLike: true, stagingFirst: true }),
  repair: Object.freeze({ minRole: 'admin', adapter: 'repair.execute', snapshotRequired: true }),
});

function roleAtLeast(role, minimum) {
  const actualRank = ROLES.indexOf(role);
  const minimumRank = ROLES.indexOf(minimum);
  return actualRank >= 0 && minimumRank >= 0 && actualRank >= minimumRank;
}

function getMutationPolicy(action) {
  const policy = MUTATION_POLICIES[action];
  if (!policy) throw new PhaseBError('UNKNOWN_ACTION', `Unknown Phase B mutation: ${String(action || '')}`);
  return policy;
}

function canonicalize(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new PhaseBError('INVALID_PARAMS', 'Parameters must contain finite numbers');
    return value;
  }
  if (value === undefined) return null;
  if (typeof value !== 'object') throw new PhaseBError('INVALID_PARAMS', 'Parameters must be JSON values');
  if (seen.has(value)) throw new PhaseBError('INVALID_PARAMS', 'Parameters must not contain circular references');

  seen.add(value);
  let clean;
  if (Array.isArray(value)) {
    clean = value.map(item => canonicalize(item, seen));
  } else {
    clean = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) clean[key] = canonicalize(value[key], seen);
    }
  }
  seen.delete(value);
  return clean;
}

function snapshotParams(params) {
  return canonicalize(params == null ? {} : params);
}

function stableParamsJson(params) {
  return JSON.stringify(snapshotParams(params));
}

function requireText(params, field, action) {
  const value = String(params[field] || '').trim();
  if (!value || value.length > 500) {
    throw new PhaseBError('INVALID_PARAMS', `${action} requires a non-empty ${field} (max 500 characters)`);
  }
}

function findSensitiveInputKey(value, path = 'params') {
  if (!value || typeof value !== 'object') return null;
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_INPUT_KEY.test(key)) return `${path}.${key}`;
    const nested = findSensitiveInputKey(item, `${path}.${key}`);
    if (nested) return nested;
  }
  return null;
}

function validateMutationParams(action, params) {
  const value = snapshotParams(params);
  const secretPath = findSensitiveInputKey(value);
  if (secretPath) {
    throw new PhaseBError(
      'SECRET_INPUT_FORBIDDEN',
      `Credentials and secrets must be supplied only by dedicated server-side adapters (${secretPath})`
    );
  }

  switch (action) {
    case 'sync.run': requireText(value, 'sync', action); break;
    case 'sync.cancel':
    case 'sync.retry': requireText(value, 'runId', action); break;
    case 'account.resync': requireText(value, 'accountId', action); break;
    case 'config.update':
      requireText(value, 'key', action);
      if (SENSITIVE_INPUT_KEY.test(String(value.key))) {
        throw new PhaseBError(
          'SECRET_CONFIG_FORBIDDEN',
          'Secret-bearing configuration must use the sealed credential workflow, not config.update'
        );
      }
      if (!Object.prototype.hasOwnProperty.call(value, 'value')) {
        throw new PhaseBError('INVALID_PARAMS', 'config.update requires value');
      }
      break;
    case 'deploy':
    case 'rollback':
      requireText(value, 'environment', action);
      requireText(value, 'expectedCurrentSha', action);
      requireText(value, 'targetSha', action);
      break;
    case 'repair': requireText(value, 'repair', action); break;
    default: getMutationPolicy(action);
  }
  return value;
}

function confirmationPhrase(action, params) {
  getMutationPolicy(action);
  const digest = crypto
    .createHash('sha256')
    .update(`${action}\n${stableParamsJson(params)}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();
  return `CONFIRM ${action.toUpperCase()} ${digest}`;
}

module.exports = {
  ROLES,
  MUTATION_POLICIES,
  roleAtLeast,
  getMutationPolicy,
  snapshotParams,
  stableParamsJson,
  confirmationPhrase,
  validateMutationParams,
  findSensitiveInputKey,
  SENSITIVE_INPUT_KEY,
};
