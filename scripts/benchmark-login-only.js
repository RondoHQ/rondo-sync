#!/usr/bin/env node
/** Re-run only the cold-login benchmark (TOTP-step spaced) and merge into the benchmark JSON. */
require('dotenv/config');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { SportlinkSession } = require('../lib/sportlink-session');
const { SportlinkApi } = require('../lib/sportlink-api');

const RUNS = 3;
const LOG = () => {};
const logger = { log: LOG, verbose: LOG, error: LOG };
const STEP = 30000;
const waitNewTotpStep = async (marginMs = 1200) => {
  const now = Date.now();
  const next = Math.floor(now / STEP) * STEP + STEP + marginMs;
  const waitMs = next - now;
  if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
};
const timed = async (fn) => {
  const t0 = process.hrtime.bigint();
  const result = await fn();
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, result };
};
const median = (xs) => {
  const v = xs.filter(x => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

(async () => {
  const browser = [];
  console.error(`[login-bench] browser cold x${RUNS} (TOTP-spaced)...`);
  for (let i = 0; i < RUNS; i++) {
    await waitNewTotpStep();
    const s = new SportlinkSession({ logger, useStorageCache: false });
    try {
      const { ms } = await timed(async () => { await s.getPage(); });
      browser.push(ms);
      console.error(`  browser run${i + 1}: ${Math.round(ms)}ms`);
    } catch (e) {
      browser.push(NaN);
      console.error(`  browser run${i + 1}: FAIL ${e.message}`);
    } finally { await s.close().catch(() => {}); }
  }

  const direct = [];
  console.error(`[login-bench] direct cold x${RUNS} (TOTP-spaced)...`);
  for (let i = 0; i < RUNS; i++) {
    await waitNewTotpStep();
    const cacheFile = path.join(os.tmpdir(), `bench-tokens-retry-${process.pid}-${i}.json`);
    try { fs.unlinkSync(cacheFile); } catch { /* new */ }
    const a = new SportlinkApi({ log: LOG, cacheFile });
    try {
      const { ms } = await timed(async () => { await a._ensureTokens(); });
      direct.push(ms);
      console.error(`  direct  run${i + 1}: ${Math.round(ms)}ms`);
    } catch (e) {
      direct.push(NaN);
      console.error(`  direct  run${i + 1}: FAIL ${e.message}`);
    } finally { try { fs.unlinkSync(cacheFile); } catch { /* gone */ } }
  }

  const benchFile = path.join(process.cwd(), 'data', 'sportlink-benchmark.json');
  const bench = JSON.parse(fs.readFileSync(benchFile, 'utf8'));
  bench.login = {
    browser: { samples: browser, median_ms: median(browser) },
    direct: { samples: direct, median_ms: median(direct) },
  };
  bench.login_note = 'cold logins spaced to fresh TOTP 30s steps (Keycloak rejects a reused OTP code)';
  fs.writeFileSync(benchFile, JSON.stringify(bench, null, 2));
  console.log(`login: browser median ${median(browser) ? Math.round(median(browser)) + 'ms' : '—'}  direct median ${median(direct) ? Math.round(median(direct)) + 'ms' : '—'}`);
  console.log('merged into', benchFile);
})().catch(e => { console.error('FAILED:', e); process.exit(1); });
