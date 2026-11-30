const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SponsitApi,
  SponsitRequestError,
  parseDataPage,
  parseCsrfToken
} = require('../lib/sponsit-api');
const { generateSponsitTotp } = require('../lib/sponsit-session');

const ORIGIN = 'https://sponsit.example';
const SECRET = 'JBSWY3DPEHPK3PXP';

/**
 * A mock of Sponsit's Laravel/Inertia surface:
 * - GET /login serves a CSRF meta + cookies
 * - POST /login requires credentials + CSRF, then (optionally) the 2FA step
 * - POST /two-factor-challenge requires the current TOTP code
 * - authenticated HTML pages carry data-page; Inertia headers yield JSON
 */
function createMockTransport({ requireOtp = true, failFirstLogin = false, breakSessionAfter = Infinity } = {}) {
  const state = {
    sessionId: 'sess-1',
    csrf: 'csrf-1',
    posts: [],
    reads: 0,
    broken: false
  };
  const loginHtml = `<html><head><meta name="csrf-token" content="${state.csrf}"></head><body><form></form></body></html>`;
  const contactsHtml = (component = 'Contacts/Index') =>
    `<html><body><div data-page="${JSON.stringify({ component, version: 'v-42' }).replace(/"/g, '&quot;')}"></div></body></html>`;

  const cookieFor = (name, value) => `${name}=${value}; path=/; secure`;

  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    const headers = options.headers || {};
    const cookies = Object.fromEntries(
      String(headers.Cookie || '').split(';').map(part => {
        const [k, ...rest] = part.trim().split('=');
        return [k, rest.join('=')];
      }).filter(([k]) => k)
    );
    const form = options.body ? Object.fromEntries(new URLSearchParams(options.body)) : null;
    const authenticated = cookies.sponsit_session === state.sessionId;

    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'set-cookie': cookieFor('XSRF-TOKEN', 'x') }
    });
    const html = (body, status = 200, extra = {}) => {
      const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
      if (extra['set-cookie'] === undefined) Object.entries(extra).forEach(([k, v]) => headers.set(k, v));
      const res = new Response(body, { status, headers });
      return res;
    };
    const htmlWithCookies = (body, status, cookies) => {
      const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
      for (const cookie of cookies) headers.append('set-cookie', cookie);
      return new Response(body, { status, headers });
    };
    const redirect = (to, extra = {}) => new Response(null, { status: 302, headers: { location: to, ...extra } });

    if (u.pathname === '/login' && (options.method || 'GET') === 'GET') {
      return htmlWithCookies(loginHtml, 200, [cookieFor('XSRF-TOKEN', 'x'), cookieFor('sponsit_session', 'guest')]);
    }
    if (u.pathname === '/login' && options.method === 'POST') {
      state.posts.push(['login', form]);
      if (failFirstLogin && state.posts.length === 1) {
        return redirect(ORIGIN + '/login');
      }
      if (form.email !== 'sponsit@example.com' || form.password !== 'pw' || form._token !== state.csrf) {
        return redirect(ORIGIN + '/login');
      }
      state.cookies = { sponsit_session: state.sessionId };
      const setSession = cookieFor('sponsit_session', state.sessionId);
      if (requireOtp) return redirect(ORIGIN + '/two-factor-challenge', { 'set-cookie': setSession });
      return redirect(ORIGIN + '/', { 'set-cookie': setSession });
    }
    if (u.pathname === '/two-factor-challenge' && options.method === 'POST') {
      state.posts.push(['otp', form]);
      if (form.code !== generateSponsitTotp(SECRET) || form._token !== state.csrf) {
        return redirect(ORIGIN + '/login');
      }
      state.sessionId = 'sess-2';
      return redirect(ORIGIN + '/', { 'set-cookie': cookieFor('sponsit_session', state.sessionId) });
    }
    // Authenticated pages
    if (!authenticated) return redirect(ORIGIN + '/login');
    const wantsInertia = headers['X-Inertia'] === 'true' || headers['X-Inertia'] === true;
    if (u.pathname === '/logos/7.png') {
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (u.pathname === '/contacts/1') {
      if (wantsInertia) {
        if (headers['X-Inertia-Version'] !== 'v-42') return html(contactsHtml('Contacts/Show'));
        return json({ component: 'Contacts/Show', props: { contact: { id: 1 }, people: [{ id: 9 }], addresses: [] } });
      }
      return html(contactsHtml('Contacts/Show'));
    }
    if (u.pathname === '/contacts') {
      if (wantsInertia) {
        if (headers['X-Inertia-Version'] !== 'v-42') return html(contactsHtml());
        if (u.searchParams.get('page') === '1') {
          return json({ component: 'Contacts/Index', props: { contacts: { data: [{ id: 1 }, { id: 2 }], last_page: 1 } } });
        }
        return json({ component: 'Contacts/Index', props: { contacts: { data: [], last_page: 1 } } });
      }
      return html(contactsHtml());
    }
    if (wantsInertia) return json({ error: 'Not Found' }, 404);
    return html('<html></html>', 404);
  };

  return { fetchImpl, state, break: () => { state.sessionId = 'sess-invalidated'; } };
}

function makeApi(mock, extra = {}) {
  return new SponsitApi({
    url: ORIGIN + '/',
    username: 'sponsit@example.com',
    password: 'pw',
    otpSecret: SECRET,
    useCache: false,
    fetchImpl: mock.fetchImpl,
    logger: { verbose: () => {}, log: () => {}, error: () => {} },
    ...extra
  });
}

test('login performs the Breeze flow (password, TOTP, contacts validation) and reads Inertia JSON', async () => {
  const mock = createMockTransport({});
  const api = makeApi(mock);

  const index = await api.requestInertia('/contacts?page=1');
  assert.equal(index.props.contacts.data.length, 2);
  assert.equal(api.loginCount, 1);
  const [loginPost, otpPost] = mock.state.posts;
  assert.equal(loginPost[0], 'login');
  assert.equal(loginPost[1].email, 'sponsit@example.com');
  assert.equal(otpPost[0], 'otp');
  assert.match(otpPost[1].code, /^\d{6}$/);

  const detail = await api.requestInertia('/contacts/1');
  assert.equal(detail.props.contact.id, 1);
  assert.equal(detail.props.people.length, 1);
});

test('a rejected login or TOTP code fails with a typed error', async () => {
  const badCreds = createMockTransport({ failFirstLogin: true });
  await assert.rejects(
    makeApi(badCreds).requestInertia('/contacts?page=1'),
    (error) => error instanceof SponsitRequestError || /login failed/i.test(error.message)
  );

  const api = makeApi(createMockTransport({}));
  api.otpSecret = 'WRONGSECRET12'; // still valid Base32, wrong code
  await assert.rejects(api.requestInertia('/contacts?page=1'), /two-factor/i);
});

test('session expiry relogs in once and retries the read', async () => {
  const mock = createMockTransport({});
  const api = makeApi(mock);
  await api.requestInertia('/contacts?page=1');
  assert.equal(mock.state.posts.length, 2); // login + otp

  mock.break(); // Sponsit invalidates the session
  const again = await api.requestInertia('/contacts?page=1');
  assert.equal(again.props.contacts.data.length, 2);
  assert.equal(mock.state.posts.length, 4); // one fresh login + otp, then the retried read
});

test('non-JSON and HTTP errors keep the SponsitRequestError contract', async () => {
  const mock = createMockTransport({});
  const api = makeApi(mock);
  await assert.rejects(api.requestInertia('/nope'), (error) => {
    assert.ok(error instanceof SponsitRequestError);
    assert.equal(error.status, 404);
    return true;
  });
});

test('file downloads validate origin, content type and size', async () => {
  const mock = createMockTransport({});
  const api = makeApi(mock);

  const file = await api.requestFile('/logos/7.png');
  assert.equal(file.contentType, 'image/png');
  assert.ok(file.buffer.length > 0);

  await assert.rejects(api.requestFile('https://other.example/logo.png'), /origin/i);
  await assert.rejects(api.requestFile('/logos/7.png', { maxBytes: 2 }), /5MB/i);
});

test('parseDataPage and parseCsrfToken handle real Sponsit markup', () => {
  const html = `<html><head><meta name="csrf-token" content="abc123"></head><body><div data-page="{&quot;component&quot;:&quot;Contacts/Index&quot;,&quot;version&quot;:&quot;v9&quot;}"></div></body></html>`;
  assert.equal(parseCsrfToken(html), 'abc123');
  const page = parseDataPage(html);
  assert.equal(page.component, 'Contacts/Index');
  assert.equal(page.version, 'v9');
  assert.equal(parseDataPage('<html></html>'), null);
});
