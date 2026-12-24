const test = require('node:test');
const assert = require('node:assert/strict');

const { SportlinkSession } = require('../lib/sportlink-session');

test('getPage closes Chromium when login initialization fails', async () => {
  let closed = false;
  const session = new SportlinkSession({ useStorageCache: false });
  session._launchBrowser = async () => ({
    close: async () => {
      closed = true;
    }
  });
  session._openContextAndLogin = async () => {
    throw new Error('OTP login failed');
  };

  await assert.rejects(session.getPage(), /OTP login failed/);
  assert.equal(closed, true);
  assert.equal(session._browser, null);
});

test('cached browser waits for the SPA redirect before accepting a session', async () => {
  let url = 'https://clubweb.sportlink.com/';
  let closed = false;
  const session = new SportlinkSession();
  const page = {
    goto: async () => {},
    waitForSelector: async () => { url = 'https://idm.sportlink.com/realms/test'; },
    url: () => url
  };
  session._browser = { newContext: async () => ({
    newPage: async () => page, close: async () => { closed = true; }
  }) };
  assert.equal(await session._tryReuse({}), false);
  assert.equal(closed, true);
});

test('reports only the first Sportlink response even if authentication fails', async () => {
  let contacts = 0;
  const session = new SportlinkSession({ onSportlinkContact: () => contacts++ });
  const context = new (require('node:events').EventEmitter)();
  const respond = url => context.emit('response', { url: () => url, status: () => 401 });
  session._observeContact(context);
  respond('https://example.org/');
  assert.equal(contacts, 0);
  respond('https://idm.sportlink.com/realms/test');
  respond('https://clubweb.sportlink.com/');
  assert.equal(contacts, 1);
});
