const test = require('node:test');
const assert = require('node:assert/strict');
const { SportlinkApi, login } = require('../lib/sportlink-api');

const tokens = () => ({ accessToken: 'old-token', refreshToken: 'refresh-token',
  accessExpiresAt: Date.now() + 3600000, refreshExpiresAt: Date.now() + 7200000 });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('explicit authorization probes use Generic without a second context lookup', async () => {
  let requests = 0;
  const api = new SportlinkApi({ cacheFile: null, fetchImpl: async (url, opts) => {
    requests++;
    assert.equal(url, 'https://clubweb.sportlink.com/navajo/entity/common/clubweb/user/ClubAuthorizations');
    assert.equal(opts.headers['X-Navajo-Instance'], 'Generic');
    return json({ ClubAuthorizations: [] });
  } });
  api._tokens = tokens();
  await api.call('user/ClubAuthorizations');
  assert.equal(requests, 1);
});

test('resolves club authorizations in Generic before using the selected union', async () => {
  const calls = [];
  const api = new SportlinkApi({ cacheFile: null, fetchImpl: async (url, opts) => {
    calls.push({ endpoint: new URL(url).pathname.split('/clubweb/')[1], union: opts.headers['X-Navajo-Instance'] });
    if (url.endsWith('/ClubAuthorizations')) return json({ ClubAuthorizations: [
      { UnionId: 'OTHER', ClubId: 'other' }, { UnionId: 'KNVB', ClubId: 'selected', IsSelected: true }
    ] });
    return json({ Members: [] });
  } });
  api._tokens = tokens();
  await api.call('member/search/SearchMembers');
  assert.deepEqual(calls, [
    { endpoint: 'user/ClubAuthorizations', union: 'Generic' },
    { endpoint: 'member/search/SearchMembers', union: 'KNVB' }
  ]);
  assert.equal(api._club, 'selected');
});

test('401 retry sends the refreshed token', async () => {
  const sent = [];
  const api = new SportlinkApi({ cacheFile: null, fetchImpl: async (url, opts) => {
    if (url.endsWith('/token')) return json({ access_token: 'new-token', refresh_token: 'new-refresh' });
    sent.push(opts.headers.Authorization);
    return sent.length === 1 ? json({}, 401) : json({ Team: [] });
  } });
  api._tokens = tokens();
  assert.deepEqual(await api.call('team/UnionTeams', { union: 'KNVB' }), { Team: [] });
  assert.deepEqual(sent, ['Bearer old-token', 'Bearer new-token']);
});

test('persistent 401 stops after one refresh', async () => {
  let requests = 0;
  let refreshes = 0;
  const api = new SportlinkApi({ cacheFile: null, fetchImpl: async (url) => {
    if (url.endsWith('/token')) {
      refreshes++;
      return json({ access_token: 'new-token', refresh_token: 'new-refresh' });
    }
    requests++;
    return json({}, 401);
  } });
  api._tokens = tokens();
  await assert.rejects(api.call('team/UnionTeams', { union: 'KNVB' }), /HTTP 401/);
  assert.equal(requests, 2);
  assert.equal(refreshes, 1);
});

test('password-only login exchanges the redirect code through the injected transport', async () => {
  let step = 0;
  const result = await login({ username: 'test', password: 'test', fetchImpl: async (url, opts) => {
    step++;
    if (step === 1) {
      assert.equal(new URL(url).searchParams.get('redirect_uri'), 'https://clubweb.sportlink.com/');
      return new Response('<form action="https://idm.sportlink.com/login"></form>');
    }
    if (step === 2) return new Response(null, { status: 302, headers: { location: 'https://clubweb.sportlink.com/#code=test-code' } });
    assert.ok(url.endsWith('/token'));
    assert.equal(opts.body.get('redirect_uri'), 'https://clubweb.sportlink.com/');
    assert.equal(opts.body.get('code'), 'test-code');
    return json({ access_token: 'access', refresh_token: 'refresh' });
  } });
  assert.equal(result.accessToken, 'access');
  assert.equal(step, 3);
});

test('parallel cold starts share one login across clients using the same cache', async t => {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'sportlink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let logins = 0;
  const options = {
    cacheFile: dir + '/tokens.json', credentials: { username: 'test', password: 'test' },
    fetchImpl: async url => {
      if (url.includes('/auth?')) {
        logins++;
        return new Response('<form action="https://idm.sportlink.com/login"></form>');
      }
      if (url.endsWith('/login')) return new Response(null, { status: 302, headers: { location: 'https://clubweb.sportlink.com/#code=test' } });
      if (url.endsWith('/token')) return json({ access_token: 'access', refresh_token: 'refresh' });
      return json({});
    }
  };
  const clients = [new SportlinkApi(options), new SportlinkApi(options)];
  await Promise.all(Array.from({ length: 16 }, (_, i) => clients[i % 2].call('user/ClubAuthorizations')));
  assert.equal(logins, 1);
  assert.deepEqual(fs.readdirSync(dir), ['tokens.json']);
});

test('parallel 401s share one refresh even when the last response arrives late', async () => {
  let refreshes = 0;
  let requests = 0;
  const api = new SportlinkApi({ cacheFile: null, fetchImpl: async (url, opts) => {
    if (url.endsWith('/token')) {
      refreshes++;
      return json({ access_token: 'new-token', refresh_token: 'new-refresh' });
    }
    if (opts.headers.Authorization === 'Bearer new-token') return json({});
    if (++requests === 8) await new Promise(resolve => setImmediate(resolve));
    return json({}, 401);
  } });
  api._tokens = tokens();
  await Promise.all(Array.from({ length: 8 }, () => api.call('user/ClubAuthorizations')));
  assert.equal(requests, 8);
  assert.equal(refreshes, 1);
});

test('parallel missing-club errors restore the selected club once and retry only once', async () => {
  let lookups = 0;
  let selections = 0;
  let reads = 0;
  const api = new SportlinkApi({ cacheFile: null, fetchImpl: async (url, opts) => {
    if (url.endsWith('/ClubAuthorizations')) {
      lookups++;
      return json({ ClubAuthorizations: [{ ClubId: 'club', UnionId: 'KNVB', IsSelected: true }] });
    }
    if (url.endsWith('/SelectClub')) {
      selections++;
      assert.equal(opts.method, 'PUT');
      assert.equal(opts.headers['X-Navajo-Instance'], 'Generic');
      assert.deepEqual(JSON.parse(opts.body), { ClubId: 'club', UnionId: 'KNVB' });
      return json(JSON.parse(opts.body));
    }
    reads++;
    if (reads <= 2 || url.endsWith('/ClubTeams')) {
      return json({ Error: true, Message: 'missing club', ViolationCodes: ['NOT_AUTHORIZED_MISSING_CLUB'] }, 420);
    }
    return json({ Team: [] });
  } });
  api._tokens = tokens();
  const results = await Promise.allSettled([api.call('team/UnionTeams'), api.call('team/ClubTeams')]);
  assert.deepEqual(results[0].value, { Team: [] });
  assert.match(results[1].reason.message, /missing club/);
  assert.deepEqual({ lookups, selections, reads }, { lookups: 1, selections: 1, reads: 4 });
});

test('club selection can expire twice within one token, including late parallel failures', async () => {
  let selections = 0;
  let missing = true;
  const api = new SportlinkApi({ cacheFile: null, fetchImpl: async (url, opts) => {
    if (url.endsWith('/ClubAuthorizations')) return json({ ClubAuthorizations: [{ ClubId: 'club', UnionId: 'KNVB' }] });
    if (url.endsWith('/SelectClub')) {
      selections++;
      missing = false;
      return json(JSON.parse(opts.body));
    }
    if (missing) {
      if (url.endsWith('/NonPlayers')) await new Promise(resolve => setImmediate(resolve));
      return json({ Error: true, ViolationCodes: ['NOT_AUTHORIZED_MISSING_CLUB'] }, 420);
    }
    return json({ ok: true });
  } });
  api._tokens = tokens();
  for (let i = 1; i <= 2; i++) {
    missing = true;
    const results = await Promise.all([api.call('team/Players'), api.call('team/NonPlayers')]);
    assert.deepEqual(results, [{ ok: true }, { ok: true }]);
    assert.equal(selections, i);
  }
});
