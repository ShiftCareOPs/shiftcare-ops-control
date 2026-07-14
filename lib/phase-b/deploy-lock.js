'use strict';

const crypto = require('crypto');
const { PhaseBError } = require('./errors');

const DEFAULT_DEPLOY_LOCK_LEASE_MS = 5 * 60 * 1000;

function lockResult({ resource, owner, token, expiresAt, release, renew }) {
  return {
    acquired: true,
    resource,
    owner,
    token,
    expiresAt,
    release,
    renew,
  };
}

function createMemoryDeployLock({ now = Date.now, tokenFactory = crypto.randomUUID } = {}) {
  const locks = new Map();

  async function release({ resource, token }) {
    const current = locks.get(resource);
    if (!current || current.token !== token) return false;
    locks.delete(resource);
    return true;
  }

  return {
    async acquire({ resource = 'deploy', owner, leaseMs = DEFAULT_DEPLOY_LOCK_LEASE_MS }) {
      if (!owner) throw new TypeError('Deploy lock owner is required');
      if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError('Deploy lock leaseMs must be positive');

      const acquiredAt = now();
      const current = locks.get(resource);
      if (current && current.expiresAt > acquiredAt) {
        return {
          acquired: false,
          resource,
          holder: { owner: current.owner, expiresAt: new Date(current.expiresAt) },
        };
      }

      const token = tokenFactory();
      const expiresAt = acquiredAt + leaseMs;
      locks.set(resource, { owner, token, acquiredAt, expiresAt });
      const renew = async () => {
        const held = locks.get(resource);
        if (!held || held.token !== token) return false;
        held.expiresAt = now() + leaseMs;
        return true;
      };
      return lockResult({
        resource,
        owner,
        token,
        expiresAt: new Date(expiresAt),
        release: () => release({ resource, token }),
        renew,
      });
    },

    release,

    async inspect(resource = 'deploy') {
      const current = locks.get(resource);
      if (!current) return null;
      return {
        resource,
        owner: current.owner,
        acquiredAt: new Date(current.acquiredAt),
        expiresAt: new Date(current.expiresAt),
        stale: current.expiresAt <= now(),
      };
    },
  };
}

function createPostgresDeployLock({ pool }) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('Postgres pool is required');

  async function release({ resource, token }) {
    const result = await pool.query(
      'DELETE FROM oa_deploy_locks WHERE resource = $1 AND token = $2',
      [resource, token]
    );
    return result.rowCount === 1;
  }

  async function renew({ resource, token, leaseMs }) {
    const result = await pool.query(
      `UPDATE oa_deploy_locks
          SET expires_at = now() + ($3 || ' milliseconds')::interval
        WHERE resource = $1 AND token = $2`,
      [resource, token, String(leaseMs)]
    );
    return result.rowCount === 1;
  }

  return {
    async acquire({ resource = 'deploy', owner, leaseMs = DEFAULT_DEPLOY_LOCK_LEASE_MS }) {
      if (!owner) throw new TypeError('Deploy lock owner is required');
      if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError('Deploy lock leaseMs must be positive');
      const token = crypto.randomUUID();
      const { rows } = await pool.query(
        `INSERT INTO oa_deploy_locks (resource, owner, token, acquired_at, expires_at)
         VALUES ($1, $2, $3, now(), now() + ($4 || ' milliseconds')::interval)
         ON CONFLICT (resource) DO UPDATE SET
           owner = EXCLUDED.owner,
           token = EXCLUDED.token,
           acquired_at = EXCLUDED.acquired_at,
           expires_at = EXCLUDED.expires_at
         WHERE oa_deploy_locks.expires_at <= now()
         RETURNING resource, owner, token, acquired_at, expires_at`,
        [resource, owner, token, String(leaseMs)]
      );

      if (!rows[0]) {
        const held = await pool.query(
          'SELECT resource, owner, expires_at FROM oa_deploy_locks WHERE resource = $1',
          [resource]
        );
        const holder = held.rows[0] || null;
        return {
          acquired: false,
          resource,
          holder: holder ? { owner: holder.owner, expiresAt: holder.expires_at } : null,
        };
      }

      return lockResult({
        resource,
        owner,
        token,
        expiresAt: rows[0].expires_at,
        release: () => release({ resource, token }),
        renew: () => renew({ resource, token, leaseMs }),
      });
    },

    release,
    renew,
  };
}

function requireAcquired(lock) {
  if (lock && lock.acquired) return lock;
  throw new PhaseBError('DEPLOY_LOCKED', 'Another deployment or rollback is already in progress', {
    retryable: true,
    details: lock && lock.holder ? { expiresAt: lock.holder.expiresAt } : null,
  });
}

module.exports = {
  createMemoryDeployLock,
  createPostgresDeployLock,
  requireAcquired,
  DEFAULT_DEPLOY_LOCK_LEASE_MS,
};
