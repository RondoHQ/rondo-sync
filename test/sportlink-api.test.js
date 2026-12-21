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
