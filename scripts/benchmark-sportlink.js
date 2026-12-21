#!/usr/bin/env node
/**
 * Benchmark: Playwright (old browser path) vs direct HTTP (new SportlinkApi).
 *
 * For each workload we run the browser variant and the direct variant N times
 * (interleaved, to spread server-side variance) and report medians.
 *
 * Results: printed table + data/sportlink-benchmark.json
 *
 * Usage: node scripts/benchmark-sportlink.js [--runs=3] [--skip-login]
 */

require('dotenv/config');
const { SPORTLINK_ORIGIN } = require('../lib/sportlink-urls');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { SportlinkSession } = require('../lib/sportlink-session');
const { SportlinkApi } = require('../lib/sportlink-api');
const { SearchMembersClient, fetchMemberBundle, fetchTeamRoster, fetchPhoto } = require('../lib/sportlink-operations');

const { runDownload: runMemberListBrowser, runDownloadDirect: runMemberListDirect } = require('../steps/download-data-from-sportlink');
const { runTeamDownload: runTeamsBrowser, runTeamDownloadDirect: runTeamsDirect, readTeamPage } = require('../steps/download-teams-from-sportlink');
const { runDownload: runDisciplineBrowser, runDownloadDirect: runDisciplineDirect } = require('../steps/download-discipline-cases');
const { fetchMemberFunctions, fetchMemberDataFromOtherPage, fetchMemberFinancialData } = require('../steps/download-functions-from-sportlink');
const { ClubDirectory } = require('../lib/club-directory');

const RUNS = (() => {
  const a = process.argv.find(x => x.startsWith('--runs='));
  return a ? Math.max(1, parseInt(a.slice(7), 10)) : 3;
})();
const SKIP_LOGIN = process.argv.includes('--skip-login');
const DEFAULT_PERSON = 'SYQG014';
const LOG = () => {};
const logger = { log: LOG, verbose: LOG, error: LOG };

const median = (xs) => {
  const valid = xs.filter(x => Number.isFinite(x));
  if (valid.length === 0) return NaN;
  const s = [...valid].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function timed(fn) {
  const t0 = process.hrtime.bigint();
  const result = await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, result };
}

/**
 * Wait until a fresh TOTP 30 s step (plus a small margin) so consecutive
 * cold logins for the same account don't reuse one OTP value — Keycloak
 * rejects a second use of the same code.
 */
async function waitNewTotpStep(marginMs = 1200) {
  const STEP = 30000;
  const now = Date.now();
  const next = Math.floor(now / STEP) * STEP + STEP + marginMs;
  const waitMs = next - now;
  if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
}

// ---------- Browser baselines that mirror the old step code ----------

/** Old ClubDirectory bootstrap+read: SPA page for headers, then page.request. */
function makeLegacyDirectory(page) {
  let headers = null;
  const HEADER_NAMES = new Set(['accept', 'authorization', 'x-navajo-entity', 'x-navajo-instance', 'x-navajo-locale']);
  return {
    async read(endpoint, params) {
      if (!headers) {
        const rp = page.waitForResponse(r =>
          new URL(r.url()).pathname === '/navajo/entity/common/clubweb/maintenance/addressbook/SearchClubFilter',
        { timeout: 45000 }).catch(() => null);
        await page.goto(`${SPORTLINK_ORIGIN}/communication/address-book/clubs`, { waitUntil: 'domcontentloaded', timeout: 45000 });
        const r = await rp;
        if (!r) throw new Error('legacy directory: no SearchClubFilter response');
        headers = Object.fromEntries(Object.entries(await r.request().allHeaders()).filter(([k]) => HEADER_NAMES.has(k)));
      }
      const url = new URL(`${SPORTLINK_ORIGIN}/navajo/entity/common/clubweb/maintenance/addressbook/${endpoint}`);
      url.search = new URLSearchParams(params).toString();
      const res = await page.request.get(url.href, { headers, timeout: 20000, maxRedirects: 0 });
      if (!res.ok()) throw new Error(`legacy directory HTTP ${res.status}`);
      return res.json();
    },
  };
}

/** Old photo path: navigate to /other, capture MemberHeader, download photo bytes. */
async function photoBrowser(page, personId) {
  const rp = page.waitForResponse(r => r.url().includes('/member/MemberHeader?'), { timeout: 20000 }).catch(() => null);
  await page.goto(`${SPORTLINK_ORIGIN}/member/member-details/${personId}/other`, { waitUntil: 'networkidle', timeout: 45000 });
  const r = await rp;
  if (!r || !r.ok()) throw new Error('photo: no MemberHeader');
  const header = await r.json();
  const url = header?.Photo?.Url;
  if (!url) throw new Error('photo: no photo URL');
  const res = await fetch(url);
  const buf = Buffer.from(await res.arrayBuffer());
  return { bytes: buf.length };
}

/** Old per-member path for the functions step: 3 page loads. */
async function memberBundleBrowser(page, personId) {
  await fetchMemberFunctions(page, personId, { verbose: LOG });
  await fetchMemberDataFromOtherPage(page, personId, { verbose: LOG });
  await fetchMemberFinancialData(page, personId, { verbose: LOG });
}

/** One club + one union team, resolved the same way both paths see it. */
async function pickTeams(api) {
  const [club, union] = await api.callAll([
    { endpoint: 'team/ClubTeams' },
    { endpoint: 'team/UnionTeams' },
  ]);
  const clubTeam = club.Team.find(t => !t.HasUnionTeamConnection) || club.Team[0];
  const unionTeam = union.Team[0];
  if (!clubTeam || !unionTeam) throw new Error('no teams found');
  return { clubTeam, unionTeam };
}

// ---------- Runner ----------

async function main() {
  const out = {
    generated_at: new Date().toISOString(),
    runs: RUNS,
    node: process.version,
    login: null,
    workloads: [],
  };

  const session = new SportlinkSession({ logger, useStorageCache: true });
  const api = new SportlinkApi({ log: LOG });
  const benchDirectory = new ClubDirectory({ api });
  let page = null;
  let benchPerson = DEFAULT_PERSON;
  let exitCode = 0;

  try {
    // Warm-up: browser (reuses storage state) + direct (reuses token cache)
    page = await session.getPage();
    await api.call('user/ClubAuthorizations');

    // Find a person with a photo for the bundle/photo workloads (unmeasured)
    try {
      const hdr = await api.call('member/MemberHeader', { params: { PublicPersonId: benchPerson } });
      if (!hdr?.Photo?.Url) {
        const list = await new SearchMembersClient(api).search({});
        for (const m of list.slice(0, 40)) {
          try {
            const h = await api.call('member/MemberHeader', { params: { PublicPersonId: m.PublicPersonId } });
            if (h?.Photo?.Url) { benchPerson = m.PublicPersonId; break; }
          } catch { /* try next */ }
        }
      }
    } catch { /* keep default */ }
    console.error(`[bench] person for bundle/photo workloads: ${benchPerson}`);

    if (!SKIP_LOGIN) {
      // ---- login benchmark (cold, sequential to avoid same-account races) ----
      console.error(`[bench] login: browser cold x${RUNS}...`);
      const browserLogins = [];
      for (let i = 0; i < RUNS; i++) {
        await waitNewTotpStep();
        const s = new SportlinkSession({ logger, useStorageCache: false });
        try {
          const { ms } = await timed(async () => { await s.getPage(); });
          browserLogins.push(ms);
        } catch (e) { browserLogins.push(NaN); console.error(`  run ${i + 1} failed: ${e.message}`); }
        finally { await s.close().catch(() => {}); }
      }
      console.error(`[bench] login: direct cold x${RUNS}...`);
      const directLogins = [];
      for (let i = 0; i < RUNS; i++) {
        await waitNewTotpStep();
        const cacheFile = path.join(os.tmpdir(), `bench-tokens-${process.pid}-${i}.json`);
        try { fs.unlinkSync(cacheFile); } catch { /* new file */ }
        const a = new SportlinkApi({ log: LOG, cacheFile });
        try {
          const { ms } = await timed(async () => { await a._ensureTokens(); });
          directLogins.push(ms);
        } catch (e) { directLogins.push(NaN); console.error(`  run ${i + 1} failed: ${e.message}`); }
        finally { try { fs.unlinkSync(cacheFile); } catch { /* gone */ } }
      }
      out.login = {
        browser: { samples: browserLogins, median_ms: median(browserLogins) },
        direct: { samples: directLogins, median_ms: median(directLogins) },
      };
      // Re-warm after cold logins (session/token may have rotated)
      page = await session.getPage();
      await api.call('user/ClubAuthorizations');
    }

    // ---- workloads (browser vs direct, interleaved) ----
    const workloads = [
      {
        name: 'member-list (SearchMembers, full club)',
        browser: () => runMemberListBrowser({ page, logger }),
        direct: () => runMemberListDirect({ api }),
      },
      {
        name: `member-bundle (1 person, 11 endpoints) [${benchPerson}]`,
        browser: () => memberBundleBrowser(page, benchPerson),
        direct: () => fetchMemberBundle(api, benchPerson),
      },
      {
        name: 'team-lists (UnionTeams + ClubTeams)',
        browser: () => runTeamsBrowser({ page, logger, rosters: false }),
        direct: () => runTeamsDirect({ api, rosters: false }),
      },
      {
        name: 'team-roster (1 club + 1 union team)',
        browser: async () => {
          const { clubTeam, unionTeam } = await pickTeams(api);
          await readTeamPage(page, `${SPORTLINK_ORIGIN}/teams/team-details/${clubTeam.PublicTeamId}/members`,
            ['ClubTeamPlayers', 'ClubTeamNonPlayers'], session, { verbose: LOG });
          await readTeamPage(page, `${SPORTLINK_ORIGIN}/teams/team-details/${unionTeam.PublicTeamId}/members`,
            ['UnionTeamPlayers', 'UnionTeamNonPlayers'], session, { verbose: LOG });
        },
        direct: async () => {
          const { clubTeam, unionTeam } = await pickTeams(api);
          await fetchTeamRoster(api, clubTeam.PublicTeamId, { isUnion: false });
          await fetchTeamRoster(api, unionTeam.PublicTeamId, { isUnion: true });
        },
      },
      {
        name: 'discipline-cases (filters + cases)',
        browser: () => runDisciplineBrowser({ page, logger }),
        direct: () => runDisciplineDirect({ api }),
      },
      {
        name: 'club-directory (search + detail)',
        browser: async () => {
          const legacy = makeLegacyDirectory(page);
          const search = await legacy.read('ClubSearchList', {
            CityName: '', ClubName: 'RODA', CommunityName: '', DistrictId: '-1', OrganizationId: '', ShowLiquidated: 'false',
          });
          const row = (search.Items || []).find(i => i.ClubIdentifier === 'BBKV42M');
          if (!row) throw new Error('RODA \'28 not in search');
          await legacy.read('ClubOfficials', {
            DistrictId: '-1', FunctionId: '-1', LastName: '', OrganizationId: 'BBKV42M',
            OrganizationName: `BBKV42M - ${row.ClubName}`,
          });
        },
        direct: async () => {
          const search = await benchDirectory.search('RODA', 'name');
          if (!search.clubs.some(c => c.id === 'BBKV42M')) throw new Error('RODA \'28 not in search');
          await benchDirectory.detail('BBKV42M');
        },
      },
      {
        name: `photo (MemberHeader + CDN download) [${benchPerson}]`,
        browser: () => photoBrowser(page, benchPerson),
        direct: async () => {
          const r = await fetchPhoto(api, benchPerson);
          if (!r.bytes) throw new Error('no photo for benchmark person');
          return r;
        },
      },
    ];

    for (const w of workloads) {
      const entry = { name: w.name, browser: [], direct: [], errors: { browser: [], direct: [] } };
      for (let i = 0; i < RUNS; i++) {
        const tag = w.name.split(' ')[0].slice(0, 18).padEnd(20);
        try {
          const { ms } = await timed(w.browser);
          entry.browser.push(ms);
          console.log(`  ${tag} browser run${i + 1}: ${Math.round(ms)}ms`);
        } catch (e) {
          entry.browser.push(NaN);
          entry.errors.browser.push(e.message);
          console.log(`  ${tag} browser run${i + 1}: FAIL ${e.message.slice(0, 70)}`);
        }
        try {
          const { ms } = await timed(w.direct);
          entry.direct.push(ms);
          console.log(`  ${tag} direct  run${i + 1}: ${Math.round(ms)}ms`);
        } catch (e) {
          entry.direct.push(NaN);
          entry.errors.direct.push(e.message);
          console.log(`  ${tag} direct  run${i + 1}: FAIL ${e.message.slice(0, 70)}`);
        }
      }
      entry.browser_median_ms = median(entry.browser);
      entry.direct_median_ms = median(entry.direct);
      entry.speedup = (Number.isFinite(entry.browser_median_ms) && Number.isFinite(entry.direct_median_ms) && entry.direct_median_ms > 0)
        ? Number((entry.browser_median_ms / entry.direct_median_ms).toFixed(1)) + 'x'
        : null;
      out.workloads.push(entry);
    }
  } catch (err) {
    exitCode = 1;
    console.error('Benchmark aborted:', err);
  } finally {
    await benchDirectory.close().catch(() => {});
    await session.close().catch(() => {});
    await api.close().catch(() => {});
  }

  // ---- output ----
  const outFile = path.join(process.cwd(), 'data', 'sportlink-benchmark.json');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));

  console.log('');
  console.log('=== Sportlink benchmark (median of ' + RUNS + ' runs) ===');
  const fmt = (x) => Number.isFinite(x) ? (x >= 1000 ? (x / 1000).toFixed(1) + 's' : Math.round(x) + 'ms') : '—';
  if (out.login) {
    const l = out.login;
    console.log(`login (cold):             browser ${fmt(l.browser.median_ms).padStart(8)}   direct ${fmt(l.direct.median_ms).padStart(8)}`);
  }
  for (const w of out.workloads) {
    console.log(`${w.name.slice(0, 46).padEnd(48)} browser ${fmt(w.browser_median_ms).padStart(8)}   direct ${fmt(w.direct_median_ms).padStart(8)}   ${w.speedup || ''}`);
  }
  console.log('');
  console.log(`Results JSON: ${outFile}`);
  process.exitCode = exitCode;
}

main();
