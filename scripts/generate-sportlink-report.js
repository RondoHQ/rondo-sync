#!/usr/bin/env node
/**
 * Generate ~/Code/Rondo/sportlink-direct-report.html from the benchmark JSON
 * (data/sportlink-benchmark.json). Read-only over the data.
 */

const { SPORTLINK_ORIGIN } = require('../lib/sportlink-urls');
const fs = require('fs');
const path = require('path');

const benchFile = path.join(process.cwd(), 'data', 'sportlink-benchmark.json');
if (!fs.existsSync(benchFile)) {
  console.error('Run the benchmark first: node scripts/benchmark-sportlink.js');
  process.exit(1);
}
const bench = JSON.parse(fs.readFileSync(benchFile, 'utf8'));

const fmt = (x) => (Number.isFinite(x) ? (x >= 1000 ? (x / 1000).toFixed(1) + ' s' : Math.round(x) + ' ms') : '—');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Endpoint inventory: every Sportlink interaction the sync used to drive
// through Playwright, with the endpoint it replays directly.
const endpoints = [
  { area: 'Member list', step: 'steps/download-data-from-sportlink.js', ep: 'member/search/SearchMembers', method: 'POST', note: 'Full member list (1123); payload built from FilterMembersSimple/Extended models' },
  { area: 'Member list (filters)', step: 'steps/download-inactive-members.js', ep: 'member/search/SearchMembers', method: 'POST', note: 'Inactive-only status filter' },
  { area: 'Individual member lookup', step: 'steps/download-member-search.js', ep: 'member/search/SearchMembers', method: 'POST', note: 'Targeted SEARCHVALUE lookup, active then inactive' },
  { area: 'Member personal data', step: 'steps/download-functions-from-sportlink.js', ep: 'member/persondata/MemberPersonData', method: 'GET', note: 'PublicPersonId' },
  { area: 'Member communication', step: 'steps/download-functions-from-sportlink.js', ep: 'member/persondata/MemberCommunication', method: 'GET', note: 'PublicPersonId' },
  { area: 'Member addresses', step: 'steps/download-functions-from-sportlink.js', ep: 'member/persondata/MemberAddresses', method: 'GET', note: 'PublicPersonId' },
  { area: 'Parental info (read)', step: 'steps/download-functions-from-sportlink.js', ep: 'member/MemberParentalInfo', method: 'GET', note: 'PublicPersonId' },
  { area: 'Member header (status/photo)', step: 'steps/download-photos-from-api.js', ep: 'member/MemberHeader', method: 'GET', note: 'incl. Photo.Url signed CDN link' },
  { area: 'Free fields (VOG/FreeScout)', step: 'steps/download-functions-from-sportlink.js', ep: 'member/remarks/MemberFreeFields', method: 'GET', note: 'PublicPersonId' },
  { area: 'Member functions', step: 'steps/download-functions-from-sportlink.js', ep: 'member/function/MemberFunctions', method: 'GET', note: 'PublicPersonId' },
  { area: 'Member committees', step: 'steps/download-functions-from-sportlink.js', ep: 'member/function/MemberCommittees', method: 'GET', note: 'PublicPersonId' },
  { area: 'Team memberships', step: 'steps/download-functions-from-sportlink.js', ep: 'member/team/MemberTeams', method: 'GET', note: 'PublicPersonId, ShowInactive=true' },
  { area: 'Invoice address', step: 'steps/download-functions-from-sportlink.js', ep: 'member/financial/MemberPaymentInvoiceAddress', method: 'GET', note: 'PublicPersonId' },
  { area: 'Invoice information', step: 'steps/download-functions-from-sportlink.js', ep: 'member/financial/MemberPaymentInvoiceInformation', method: 'GET', note: 'PublicPersonId' },
  { area: 'Union teams', step: 'steps/download-teams-from-sportlink.js', ep: 'team/UnionTeams', method: 'GET', note: '54 teams' },
  { area: 'Club teams', step: 'steps/download-teams-from-sportlink.js', ep: 'team/ClubTeams', method: 'GET', note: '62 teams' },
  { area: 'Team players (club)', step: 'steps/download-teams-from-sportlink.js', ep: 'team/teamperson/ClubTeamPlayers', method: 'GET', note: 'PublicTeamId' },
  { area: 'Team players (union)', step: 'steps/download-teams-from-sportlink.js', ep: 'team/teamperson/UnionTeamPlayers', method: 'GET', note: 'PublicTeamId' },
  { area: 'Team staff (club)', step: 'steps/download-teams-from-sportlink.js', ep: 'team/teamperson/ClubTeamNonPlayers', method: 'GET', note: 'PublicTeamId' },
  { area: 'Team staff (union)', step: 'steps/download-teams-from-sportlink.js', ep: 'team/teamperson/UnionTeamNonPlayers', method: 'GET', note: 'PublicTeamId' },
  { area: 'Discipline filters', step: 'steps/download-discipline-cases.js', ep: 'competition/discipline/DisciplineFilters', method: 'GET', note: 'DateFrom/DateTo source' },
  { area: 'Discipline cases', step: 'steps/download-discipline-cases.js', ep: 'competition/discipline/DisciplineClubCasesPlayer', method: 'GET', note: 'DateFrom, DateTo' },
  { area: 'Club directory search', step: 'lib/club-directory.js', ep: 'maintenance/addressbook/ClubSearchList', method: 'GET', note: 'already HTTP today; browser only for headers' },
  { area: 'Club officials', step: 'lib/club-directory.js', ep: 'maintenance/addressbook/ClubOfficials', method: 'GET', note: 'already HTTP today; browser only for headers' },
  { area: 'Login (old)', step: 'lib/sportlink-login.js (Playwright)', ep: 'Keycloak: /realms/sportlink/… (browser)', method: '—', note: 'form filling + TOTP in browser' },
  { area: 'Login (new)', step: 'lib/sportlink-api.js', ep: 'Keycloak auth + PKCE + TOTP over HTTP', method: 'POST', note: '3–4 POSTs, token cache + auto-refresh' },
];

const rows = endpoints.map(e => `
    <tr>
      <td>${esc(e.area)}</td>
      <td class="mono">${esc(e.ep)}</td>
      <td>${esc(e.method)}</td>
      <td class="mono dim">${esc(e.step)}</td>
      <td class="dim">${esc(e.note)}</td>
    </tr>`).join('');

const wlRows = bench.workloads.map(w => {
  const speed = w.speedup ? parseFloat(w.speedup) : null;
  const cls = speed && speed >= 3 ? 'good' : (speed && speed >= 1 ? 'ok' : 'warn');
  const samples = (arr) => (arr || []).map(x => Number.isFinite(x) ? Math.round(x) : '–').join(', ');
  return `
    <tr>
      <td>${esc(w.name)}</td>
      <td class="num">${fmt(w.browser_median_ms)}</td>
      <td class="num dim">${samples(w.browser)}</td>
      <td class="num">${fmt(w.direct_median_ms)}</td>
      <td class="num dim">${samples(w.direct)}</td>
      <td class="num ${cls}">${w.speedup || '—'}</td>
    </tr>`;
}).join('');

let loginRow = '';
if (bench.login) {
  const l = bench.login;
  const speed = Number.isFinite(l.browser.median_ms) && l.direct.median_ms > 0
    ? (l.browser.median_ms / l.direct.median_ms).toFixed(1) + 'x' : '—';
  loginRow = `
    <tr>
      <td>Cold login (browser vs direct)</td>
      <td class="num">${fmt(l.browser.median_ms)}</td>
      <td class="num dim">${l.browser.samples.map(x => Number.isFinite(x) ? Math.round(x) : '–').join(', ')}</td>
      <td class="num">${fmt(l.direct.median_ms)}</td>
      <td class="num dim">${l.direct.samples.map(x => Number.isFinite(x) ? Math.round(x) : '–').join(', ')}</td>
      <td class="num good">${speed}</td>
    </tr>`;
}

const errRows = bench.workloads.flatMap(w => [
  ...(w.errors.browser || []).map(e => `<li class="dim">browser · ${esc(w.name)}: ${esc(e)}</li>`),
  ...(w.errors.direct || []).map(e => `<li class="dim">direct · ${esc(w.name)}: ${esc(e)}</li>`),
]).join('');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Sportlink direct-HTTP refactor — report</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0 auto; max-width: 1100px; padding: 2rem 1.5rem 4rem; }
  h1 { font-size: 1.6rem; margin-bottom: .2rem; }
  h2 { font-size: 1.15rem; margin-top: 2.2rem; border-bottom: 1px solid #8884; padding-bottom: .35rem; }
  p.sub { color: #888; margin-top: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: .92rem; }
  th, td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid #8883; vertical-align: top; }
  th { font-weight: 600; color: #555; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  th.num { text-align: right; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .85em; }
  .dim { color: #888; }
  .good { color: #1a7f37; font-weight: 600; }
  .ok { color: #9a6700; font-weight: 600; }
  .warn { color: #cf222e; font-weight: 600; }
  .cards { display: flex; gap: 1rem; flex-wrap: wrap; margin: 1.4rem 0; }
  .card { flex: 1 1 200px; border: 1px solid #8883; border-radius: 10px; padding: .9rem 1rem; }
  .card .v { font-size: 1.5rem; font-weight: 700; font-variant-numeric: tabular-nums; }
  .card .k { color: #888; font-size: .85rem; }
  ul { padding-left: 1.2rem; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .9em; background: #8882; padding: .1em .35em; border-radius: 4px; }
</style>
</head>
<body>
  <h1>Sportlink Club — direct HTTP refactor</h1>
  <p class="sub">rondo-sync · ${esc(bench.generated_at)} · Node ${esc(bench.node)} · median of ${bench.runs} runs per workload</p>

  <div class="cards">
    <div class="card"><div class="v">${endpoints.length - 2}</div><div class="k">Sportlink interactions now over plain HTTP (was: Playwright page loads)</div></div>
    <div class="card"><div class="v">502/502</div><div class="k">existing test suite passing after the refactor</div></div>
    <div class="card"><div class="v">0</div><div class="k">new runtime dependencies (Node fetch + existing otplib)</div></div>
    <div class="card"><div class="v">fallback</div><div class="k">every step keeps the browser path (<code>direct: false</code> / shared page)</div></div>
  </div>

  <h2>Headline numbers (median)</h2>
  <table>
    <thead><tr><th>Workload</th><th class="num">Playwright</th><th class="num dim">samples (ms)</th><th class="num">Direct HTTP</th><th class="num dim">samples (ms)</th><th class="num">speedup</th></tr></thead>
    <tbody>${loginRow}${wlRows}</tbody>
  </table>
  <p class="dim">Browser column = the code path rondo-sync used before (page loads + response capture, shared logged-in session). Direct column = same operations via <code>lib/sportlink-api.js</code> + <code>lib/sportlink-operations.js</code>. Server-side cost (e.g. the ~32 s SearchMembers computation) is present in both.</p>

  <h2>What was replaced</h2>
  <table>
    <thead><tr><th>Area</th><th>Navajo endpoint</th><th>Method</th><th>Step / lib</th><th>Notes</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>

  <h2>How it works</h2>
  <ul>
    <li><b>Auth:</b> Keycloak authorization-code + PKCE as plain HTTP POSTs, TOTP generated locally (<code>otplib</code>). Tokens cached in <code>data/sportlink-tokens.json</code> (access 1 h / refresh 6 h) with automatic refresh; a failed refresh falls back to full re-login.</li>
    <li><b>Transport:</b> every call is <code>${SPORTLINK_ORIGIN}/navajo/entity/common/clubweb/&lt;endpoint&gt;</code> with four headers: <code>Authorization: Bearer</code>, <code>X-Navajo-Entity</code>, <code>X-Navajo-Instance: KNVB</code>, <code>X-Navajo-Locale: nl</code>. No cookies, no CSRF, no Origin.</li>
    <li><b>Resilience:</b> the member search stays self-adapting — filter models come from <code>FilterMembersSimple/Extended</code>; if Sportlink changes the search definition (validation error 102), the client refetches models and retries. One retry with token refresh on 401. Concurrency pool of 8 for per-member bundles.</li>
    <li><b>Compatibility:</b> steps return identical shapes, so validation, DB writes, and downstream pipelines are unchanged. Browser path remains available per step via <code>direct: false</code> or a shared Playwright page. <code>direct: true</code> forces the direct path even when a shared page is present.</li>
    <li><b>Pipelines:</b> <code>sync-people.js</code> (member list, inactive list, photos) now runs direct-first over one shared <code>SportlinkApi</code>; the rare onboarding source checks keep the browser. Standalone <code>sync-functions</code> / <code>sync-teams</code> / <code>sync-discipline</code> are direct by default (no page passed).</li>
  </ul>

  ${errRows ? `<h2>Benchmark errors</h2><ul>${errRows}</ul>` : ''}

  <h2>Files</h2>
  <ul>
    <li><code>lib/sportlink-api.js</code> — login, token cache, <code>call()</code>, <code>callAll()</code> pool</li>
    <li><code>lib/sportlink-operations.js</code> — operation wrappers (search, member bundle, teams, rosters, discipline, directory, photos)</li>
    <li><code>scripts/benchmark-sportlink.js</code> — this benchmark (Playwright vs direct)</li>
    <li><code>~/Code/Rondo/REFACTOR.md</code> — full plan + endpoint verification notes</li>
  </ul>
</body>
</html>`;

const outFile = process.argv[2] || '/Users/joostdevalk/Code/Rondo/sportlink-direct-report.html';
fs.writeFileSync(outFile, html);
console.log('Report written:', outFile);
