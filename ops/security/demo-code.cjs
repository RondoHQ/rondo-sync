'use strict';

// One systemd socket activation per login. Never accept a caller-supplied
// message or destination. Do not log request data or provider responses.
const fs = require('node:fs');
const { createRequire } = require('node:module');

async function deliver(line, recipient, mail, from) {
  const request = JSON.parse(line);
  if (!Array.isArray(request) || request.length !== 2 ||
      request[0] !== recipient || typeof request[1] !== 'string' ||
      !/^[0-9]{8}$/.test(request[1])) return false;

  const response = await mail.emails.compose().from('Rondo Security <' + from + '>')
    .to(recipient).subject('[Rondo Demo] Inlogcode')
    .text('Je verificatiecode voor demo.rondo.club is ' + request[1] + '. Deel deze code met niemand.')
    .send();
  return Boolean(response?.message_id || response?.id);
}

async function main() {
  const load = createRequire('/srv/rondo-sync/package.json');
  const recipient = fs.readFileSync(process.env.CREDENTIALS_DIRECTORY + '/recipient', 'utf8').trim();
  const env = load('dotenv').parse(fs.readFileSync('/srv/rondo-sync/.env'));
  const { Lettermint } = load('lettermint');
  const mail = new Lettermint({ sendingToken: env.LETTERMINT_API_TOKEN });
  let line = '';
  for await (const chunk of process.stdin) {
    line += chunk.toString();
    if (line.length > 512) break;
    if (line.includes('\n')) {
      if (await deliver(line, recipient, mail, env.LETTERMINT_FROM_EMAIL)) {
        process.stdout.write('OK\n');
        return;
      }
      break;
    }
  }
  process.stdout.write('NO\n');
}

if (require.main === module) main().catch(() => { process.exitCode = 1; });
module.exports = { deliver };
