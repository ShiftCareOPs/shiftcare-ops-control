/**
 * Screenshot the processing ticker states against a stub-agent server — no
 * API key, DB, or Google creds needed.
 *
 *   node scripts/screenshot-ticker.js
 *
 * Boots `node server.js` with AGENT_STUB=1 DEV_LOGIN=1 on a scratch port,
 * drives it with headless chromium (playwright-core; resolved from this
 * repo's node_modules or the sibling ultra-mega-dashboard checkout), and
 * writes docs/screenshots/ticker-{thinking,tool-running,waiting-approval,
 * reload-midturn,resolved}.png.
 *
 * The stub agent streams within milliseconds, so the pure "thinking…" state
 * is pinned by closing the EventSource before sending (no events render),
 * and the tool-line state is injected through handleStreamEvent — the exact
 * code path a live SSE tool event takes. The approval states are captured
 * fully end-to-end via the stub's parked deploy turn.
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = 3122;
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

async function shoot(page, name) {
  await page.screenshot({ path: path.join(OUT_DIR, name) });
  console.log(`wrote ${name}`);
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
      ALLOWED_EMAILS: 'dev@localhost',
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

      // --- 1. plain "thinking…" with the elapsed counter running ---
      await page.click('#new-session');
      await page.waitForFunction(() => !!eventSource, { timeout: 5000 });
      await page.evaluate(() => eventSource.close()); // freeze the silent gap
      await page.fill('#input', 'How many AU companies are in the warehouse?');
      await page.click('#send');
      await page.waitForSelector('.ticker');
      await page.waitForTimeout(2400); // let the counter show ~2s
      await shoot(page, 'ticker-thinking.png');

      // --- 2. latest [tool] notice inline under the ticker ---
      await page.evaluate(() => handleStreamEvent({
        type: 'tool',
        tool: 'Bash',
        summary: 'psql "$DATABASE_URL" -c "SELECT count(*) FROM hs_companies WHERE hs_country_code = \'AU\'"',
      }));
      await page.waitForSelector('.ticker-tool:not([hidden])');
      await shoot(page, 'ticker-tool-running.png');

      // --- 3. parked on an approval (live SSE, end to end) ---
      await page.click('#new-session');
      await page.waitForSelector('#input');
      await page.fill('#input', 'Please deploy the latest ops-agent build to Railway');
      await page.click('#send');
      await page.waitForSelector('.approval-card', { timeout: 10000 });
      await page.waitForFunction(
        () => document.querySelector('.ticker-status')?.textContent === 'waiting for approval…',
        { timeout: 5000 }
      );
      await page.waitForTimeout(1500); // let the counter tick
      await shoot(page, 'ticker-waiting-approval.png');

      // --- 4. reload mid-turn: turnRunning from the messages payload ---
      await page.reload();
      await page.waitForSelector('.ticker', { timeout: 10000 });
      await page.waitForFunction(
        () => document.querySelector('.ticker-status')?.textContent === 'waiting for approval…',
        { timeout: 5000 }
      );
      await shoot(page, 'ticker-reload-midturn.png');

      // --- 5. clean resolution: approve → stream → ticker gone ---
      await page.click('.approval-card .btn-approve');
      await page.waitForSelector('.approval-card.approved', { timeout: 10000 });
      await page.waitForFunction(() => !document.querySelector('.msg.assistant.streaming'), { timeout: 10000 });
      await page.waitForFunction(() => !document.querySelector('.ticker'), { timeout: 10000 });
      await page.waitForTimeout(300);
      await shoot(page, 'ticker-resolved.png');
    } finally {
      await browser.close();
    }
  } finally {
    server.kill();
  }
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
