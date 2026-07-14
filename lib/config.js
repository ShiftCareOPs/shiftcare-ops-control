/**
 * Env → config. One place that reads process.env; everything else takes a
 * config object, so tests can build configs without touching the real env.
 *
 * Production refuses to boot on unsafe config (see collectProductionConfigIssues).
 */

'use strict';

function parseEmails(raw) {
  return String(raw || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(e => /^[^\s@]+@[^\s@]+$/.test(e));
}

function validDomain(domain) {
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  return new RegExp(`^${label}(?:\\.${label})+$`, 'i').test(String(domain || ''));
}

function intFromEnv(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function validMasterKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^[0-9a-f]{64}$/i.test(s)) return true;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return false;
  return Buffer.from(s, 'base64').length === 32;
}

function loadConfig(env) {
  const e = env || process.env;
  return {
    isProd: e.NODE_ENV === 'production',
    isRailway: !!e.RAILWAY_ENVIRONMENT_ID,
    port: intFromEnv(e.PORT, 3200),
    baseUrl: String(e.BASE_URL || '').replace(/\/$/, ''),
    sessionSecret: e.SESSION_SECRET || 'dev-secret-change-me',

    googleClientId: e.GOOGLE_CLIENT_ID || '',
    googleClientSecret: e.GOOGLE_CLIENT_SECRET || '',
    // Staff sign in with their shiftcare.com Google accounts. ADMIN_EMAILS
    // determines fixed admins but never bypasses the domain restriction.
    allowedDomain: String(e.ALLOWED_GOOGLE_DOMAIN || 'shiftcare.com').trim().toLowerCase(),
    adminEmails: parseEmails(e.ADMIN_EMAILS),
    devLogin: e.DEV_LOGIN === '1',

    databaseUrl: e.DATABASE_URL || '',      // ops DB (this app's own tables)
    warehouseRoUrl: e.DATABASE_RO_URL || '', // warehouse Postgres, read-only role

    anthropicApiKey: e.ANTHROPIC_API_KEY || '',
    agentModel: e.AGENT_MODEL || 'claude-opus-4-8',
    agentThinking: (e.AGENT_THINKING || 'adaptive').toLowerCase(), // 'adaptive' | 'off'
    agentMaxTokens: intFromEnv(e.AGENT_MAX_TOKENS, 8192),
    maxToolRounds: intFromEnv(e.AGENT_MAX_TOOL_ROUNDS, 12),

    dailyTokenQuota: intFromEnv(e.DAILY_TOKEN_QUOTA, 500_000), // per user per UTC day
    rateLimitTurnsPerHour: intFromEnv(e.RATE_LIMIT_TURNS_PER_HOUR, 30),

    credMasterKey: e.CRED_MASTER_KEY || '', // 32-byte base64 or hex; sealed store disabled if unset

    railwayApiToken: e.RAILWAY_API_TOKEN || '',   // project-scoped token for the NEW ops project
    railwayProjectId: e.RAILWAY_PROJECT_ID || '',

    sqlRowLimit: intFromEnv(e.SQL_ROW_LIMIT, 500),
    sqlTimeoutMs: intFromEnv(e.SQL_TIMEOUT_MS, 15_000),
  };
}

/** Human-readable problems that make production unsafe. Empty array = good. */
function collectProductionConfigIssues(cfg) {
  const issues = [];
  if (cfg.isRailway && !cfg.isProd) {
    issues.push('NODE_ENV must be production on Railway.');
  }
  if (!cfg.sessionSecret || cfg.sessionSecret === 'dev-secret-change-me' || cfg.sessionSecret.length < 32) {
    issues.push('SESSION_SECRET missing/weak (need >= 32 chars, not the dev default).');
  }
  if (!cfg.googleClientId) issues.push('GOOGLE_CLIENT_ID is not set.');
  if (!cfg.googleClientSecret) issues.push('GOOGLE_CLIENT_SECRET is not set.');
  if (!cfg.baseUrl) issues.push('BASE_URL is not set — the OAuth redirect will be wrong.');
  else {
    try {
      const u = new URL(cfg.baseUrl);
      if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash) {
        issues.push('BASE_URL must be a clean https:// origin (no path, credentials, query, or fragment).');
      }
    } catch {
      issues.push('BASE_URL is not a valid URL.');
    }
  }
  if (!validDomain(cfg.allowedDomain)) {
    issues.push('ALLOWED_GOOGLE_DOMAIN is not a valid domain.');
  } else if (cfg.allowedDomain !== 'shiftcare.com') {
    issues.push('ALLOWED_GOOGLE_DOMAIN must be shiftcare.com for this console.');
  }
  if (cfg.adminEmails.length === 0) {
    issues.push('ADMIN_EMAILS is empty — no admins exist. Set comma-separated emails (Paul + Scott + Chris).');
  }
  const outsideAdmins = cfg.adminEmails.filter(e => !e.endsWith(`@${cfg.allowedDomain}`));
  if (outsideAdmins.length) {
    issues.push('Every ADMIN_EMAILS entry must belong to ALLOWED_GOOGLE_DOMAIN.');
  }
  if (!cfg.databaseUrl) issues.push('DATABASE_URL is not set — roles/audit/quota cannot persist.');
  if (cfg.warehouseRoUrl && cfg.warehouseRoUrl === cfg.databaseUrl) {
    issues.push('DATABASE_RO_URL must not be the ops DATABASE_URL; use a dedicated read-only warehouse role.');
  }
  if (!cfg.anthropicApiKey) issues.push('ANTHROPIC_API_KEY is not set — the agent cannot run.');
  if (!['adaptive', 'off'].includes(cfg.agentThinking)) {
    issues.push('AGENT_THINKING must be adaptive or off.');
  }
  if (!!cfg.railwayApiToken !== !!cfg.railwayProjectId) {
    issues.push('RAILWAY_API_TOKEN and RAILWAY_PROJECT_ID must be set together or both omitted.');
  }
  if (cfg.credMasterKey && !validMasterKey(cfg.credMasterKey)) {
    issues.push('CRED_MASTER_KEY is set but is not a 32-byte base64 or 64-character hex key.');
  }
  if (cfg.devLogin) issues.push('DEV_LOGIN=1 must never be set in production.');
  return issues;
}

function checkProductionConfig(cfg) {
  if (!cfg.isProd && !cfg.isRailway) return;
  const issues = collectProductionConfigIssues(cfg);
  if (issues.length === 0) return;
  console.error('[ops-console] FATAL: production config is unsafe — refusing to start.');
  issues.forEach((msg, i) => console.error(`  ${i + 1}. ${msg}`));
  process.exit(1);
}

module.exports = {
  loadConfig,
  parseEmails,
  validDomain,
  validMasterKey,
  collectProductionConfigIssues,
  checkProductionConfig,
};
