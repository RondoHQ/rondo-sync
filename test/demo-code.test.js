const test = require('node:test');
const assert = require('node:assert/strict');
const { deliver } = require('../ops/security/demo-code.cjs');

const to = 'admin@example.invalid';
test('demo relay refuses other addresses, message bodies and malformed codes', async () => {
  for (const data of [['other@example.invalid', '12345678'], [to, 12345678],
    [to, '12345678', 'custom text'], [to, '12345678\n'], [to, '1234567'], {}]) {
    assert.equal(await deliver(JSON.stringify(data), to, null), false);
  }
  await assert.rejects(deliver('{', to, null), SyntaxError);
});

test('demo relay uses the fixed security template and requires provider acceptance', async () => {
  const calls = {};
  const email = {};
  for (const field of ['from', 'to', 'subject', 'text']) {
    email[field] = value => { calls[field] = value; return email; };
  }
  const send = () => deliver(JSON.stringify([to, '01234567']), to, { email }, 'sender@example.invalid');
  email.send = async () => ({});
  assert.equal(await send(), false);
  email.send = async () => ({ message_id: 'accepted' });
  assert.equal(await send(), true);
  assert.equal(calls.to, to);
  assert.equal(calls.from, 'Rondo Security <sender@example.invalid>');
  assert.match(calls.text, /01234567/);
});
