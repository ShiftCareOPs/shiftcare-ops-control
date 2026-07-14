/**
 * ShiftCare Ops Console — Phase A boot.
 *
 * Multi-user operations control console: domain-restricted Google sign-in,
 * DB-backed roles, append-only audit, typed confirmations, sealed credential
 * store, and a server-side Claude agent with a read-only toolbelt.
 *
 * Runs from env vars alone — see .env.example. Deploys to its own dedicated
 * Railway project (ops.shiftcaretools.online).
 */

'use strict';

const { loadConfig, checkProductionConfig } = require('./lib/config');
const { createPgStore, createMemoryStore } = require('./lib/store');
const { createApp } = require('./lib/app');
const { buildScrubberFromEnv } = require('./lib/scrubber');
const { buildRedactor } = require('./lib/redact');

const config = loadConfig(process.env);
checkProductionConfig(config);
const redactLog = buildRedactor(buildScrubberFromEnv(process.env));

// ----- ops DB (this app's own tables) -----

let store;
let opsPool = null;
if (config.databaseUrl) {
  const { Pool } = require('pg');
  opsPool = new Pool({ connectionString: config.databaseUrl, max: 5 });
  opsPool.on('error', err => console.error('[ops-console] ops pg pool error:', redactLog(err.message)));
  store = createPgStore(opsPool);
} else {
  console.warn('[ops-console] DATABASE_URL not set — using in-memory store (dev only, nothing persists)');
  store = createMemoryStore();
}

// ----- warehouse (read-only role) -----
// Three read-only defences stack here: the SELECT-only SQL guard, the
// read-only DB role Paul provisions, and default_transaction_read_only=on.

let warehousePool = null;
if (config.warehouseRoUrl) {
  const { Pool } = require('pg');
  warehousePool = new Pool({
    connectionString: config.warehouseRoUrl,
    max: 3,
    options: `-c default_transaction_read_only=on -c statement_timeout=${config.sqlTimeoutMs}`,
  });
  warehousePool.on('error', err => console.error('[ops-console] warehouse pg pool error:', redactLog(err.message)));
} else {
  console.warn('[ops-console] DATABASE_RO_URL not set — warehouse queries disabled (agent degrades gracefully)');
}

// ----- Anthropic (one company key, server-side only) -----

let anthropic = null;
if (config.anthropicApiKey) {
  const Anthropic = require('@anthropic-ai/sdk');
  anthropic = new Anthropic({ apiKey: config.anthropicApiKey });
} else {
  console.warn('[ops-console] ANTHROPIC_API_KEY not set — agent disabled');
}

const { app } = createApp({ config, env: process.env, store, warehousePool, anthropic });

async function main() {
  await store.init();
  app.listen(config.port, () => {
    console.log(
      `[ops-console] listening on :${config.port} ` +
      `(store=${store.kind}, agent=${anthropic ? config.agentModel : 'disabled'}, ` +
      `warehouse=${warehousePool ? 'on' : 'off'}, railway=${config.railwayApiToken && config.railwayProjectId ? 'on' : 'off'})`
    );
  });
}

if (require.main === module) {
  main().catch(err => {
    console.error('[ops-console] fatal on boot:', redactLog(err && err.stack ? err.stack : err.message || String(err)));
    process.exit(1);
  });
}

module.exports = { app };
