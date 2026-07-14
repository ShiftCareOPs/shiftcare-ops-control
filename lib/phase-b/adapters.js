'use strict';

const { PhaseBError } = require('./errors');

const ADAPTER_METHODS = Object.freeze({
  sync: Object.freeze(['run', 'cancel', 'retry', 'resyncAccount']),
  config: Object.freeze(['update']),
  deploy: Object.freeze(['getCurrentSha', 'deploy', 'rollback']),
  repair: Object.freeze(['snapshot', 'execute']),
});

/*
 * Adapter contract:
 * - a resolved promise means the remote operation succeeded/was accepted;
 * - a failed/rejected operation must throw (preferably a PhaseBError);
 * - adapters obtain dedicated credentials only inside their server-side
 *   implementation and never return credentials in results;
 * - deploy methods honor params.signal where their client supports aborting;
 * - getCurrentSha performs a fresh authoritative read, not a cached lookup.
 */

function unavailable(group, method, reason) {
  return async function failClosedAdapter() {
    throw new PhaseBError(
      'ADAPTER_UNAVAILABLE',
      `${group}.${method} is unavailable: ${reason}`,
      { retryable: false }
    );
  };
}

function createFailClosedAdapters({ reason = 'dedicated service credentials/configuration are not installed' } = {}) {
  const adapters = {};
  for (const [group, methods] of Object.entries(ADAPTER_METHODS)) {
    adapters[group] = {};
    for (const method of methods) adapters[group][method] = unavailable(group, method, reason);
  }
  return adapters;
}

function createAdapters(overrides = {}, options = {}) {
  const adapters = createFailClosedAdapters(options);
  for (const [group, methods] of Object.entries(ADAPTER_METHODS)) {
    for (const method of methods) {
      const candidate = overrides[group] && overrides[group][method];
      if (candidate !== undefined && typeof candidate !== 'function') {
        throw new TypeError(`Adapter ${group}.${method} must be a function`);
      }
      if (candidate) adapters[group][method] = candidate;
    }
  }
  return adapters;
}

module.exports = { ADAPTER_METHODS, createFailClosedAdapters, createAdapters };
