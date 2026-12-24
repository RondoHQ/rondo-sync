const fs = require('node:fs');
const path = require('node:path');

const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' });
const defaultDir = path.join(process.cwd(), 'logs');

function record(event, { now = new Date(), dir = defaultDir } = {}) {
  if (process.env.NODE_TEST_CONTEXT && dir === defaultDir) return;
  const source = path.basename(process.argv[1] || 'node', '.js');
  const entry = { time: now.toISOString(), event, source };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `sportlink-auth-${day.format(now)}.jsonl`),
      JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (error) {
    console.error('Cannot record Sportlink authentication event:', error.code);
  }
}

async function track(event, action) {
  try {
    const result = await action();
    record(event);
    return result;
  } catch (error) {
    record(event + '-failed');
    throw error;
  }
}

function report(dir = defaultDir, dates) {
  const rows = [];
  if (!fs.existsSync(dir)) return rows;
  for (const file of fs.readdirSync(dir).sort()) {
    const match = /^sportlink-auth-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file);
    if (!match || (dates && !dates.includes(match[1]))) continue;
    const counts = new Map();
    for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      if (!line) continue;
      let event;
      try { ({ event } = JSON.parse(line)); } catch { counts.set('invalid', 1); continue; }
      counts.set(event, (counts.get(event) || 0) + 1);
    }
    const count = key => counts.get(key) || 0;
    rows.push({
      ...(counts.has('invalid') ? { incomplete: true } : {}),
      dag: match[1], logins: count('api') + count('browser'),
      api: count('api'), browser: count('browser'),
      hergebruikt: count('api-reuse') + count('browser-reuse'),
      mislukt: count('api-failed') + count('browser-failed'),
      vernieuwd: count('refresh'), vernieuwenMislukt: count('refresh-failed'),
      clubHersteld: count('select'), clubMislukt: count('select-failed')
    });
  }
  return rows;
}

if (require.main === module) console.table(report().slice(-31));
module.exports = { record, track, report };
