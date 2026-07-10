/**
 * Screenshot the Phase-2 approval card (pending + approved states) against a
 * stub-agent server — no API key, DB, or Google creds needed.
 *
 *   node scripts/screenshot-approvals.js
 *
 * Boots `node server.js` with AGENT_STUB=1 DEV_LOGIN=1 on a scratch port,
 * drives it with headless chromium (playwright-core; resolved from this
 * repo's node_modules or the sibling ultra-mega-dashboard checkout), and
 * writes docs/screenshots/approval-card-{pending,approved}.png.
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = 3121;
const BASE = `http://localhost:${PORT}`;
const OUT_DIR = path.join(__dirname, '..', 'docs', 'screenshots');

function requirePlaywrightCore() {
  const candidates = [
    'playwright-core',
    path.join(__dirname, '..', '..', 'ultra-mega-dashboard', 'node_modules', 'playwright-core'),
  ];
  for (const c of candidates) {
    try { return require(c); } catch { /* next */ }
  }
  throw new Error('playwright-core not found — npm i -D playwright-core, or keep the sibling ultra-mega-dashboard checkout');
}

async function waitForHealthz(deadlineMs = 15000) {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('server did not come up');
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'development',
      AGENT_STUB: '1',
      DEV_LOGIN: '1',
      ALLOWED_EMAILS: 'dev@localhost', // requireAuth re-checks the allowlist per request
      DATABASE_URL: '', // in-memory store
      APPROVAL_TIMEOUT_MS: '600000',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  try {
    await waitForHealthz();

    const { chromium } = requirePlaywrightCore();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(`${BASE}/auth/dev`);
      await page.waitForSelector('#new-session');
      await page.click('#new-session');
      await page.waitForSelector('#input');
      await page.fill('#input', 'Please deploy the latest ops-agent build to Railway');
      await page.click('#send');

      // stub agent requests approval for `railway up …` → pending card
      await page.waitForSelector('.approval-card', { timeout: 10000 });
      await page.waitForTimeout(400); // settle fonts/stream
      await page.screenshot({ path: path.join(OUT_DIR, 'approval-card-pending.png') });
      console.log('wrote approval-card-pending.png');

      await page.click('.approval-card .btn-approve');
      await page.waitForSelector('.approval-card.approved', { timeout: 10000 });
      // let the stub finish streaming its post-approval reply
      await page.waitForFunction(() => !document.querySelector('.msg.assistant.streaming'), { timeout: 10000 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(OUT_DIR, 'approval-card-approved.png') });
      console.log('wrote approval-card-approved.png');
    } finally {
      await browser.close();
    }
  } finally {
    server.kill();
  }
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
