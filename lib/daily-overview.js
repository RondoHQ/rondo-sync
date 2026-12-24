const { getDailyRuns, PIPELINE_CONFIG } = require('./dashboard-queries');
const { report } = require('./sportlink-auth-log');

const zone = { timeZone: 'Europe/Amsterdam' };
const localDay = new Intl.DateTimeFormat('sv-SE', zone);
const localTime = new Intl.DateTimeFormat('nl-NL', { ...zone, timeStyle: 'short' });
const shortDate = new Intl.DateTimeFormat('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const fullDate = new Intl.DateTimeFormat('nl-NL', { dateStyle: 'full', timeZone: 'UTC' });
const shift = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);

const names = {
  people: 'Leden', functions: 'Functies en VOG', 'functions-full': 'Functies en VOG (volledig)',
  reverse: 'Terug naar Sportlink', 'player-history': 'Spelershistorie', 'former-members': 'Oud-leden',
  discipline: 'Tuchtzaken', 'freescout-conversations': 'FreeScout-gesprekken', nikki: 'Nikki'
};

// Use pipeline summaries. Step totals also count downloads and intermediate work.
const metrics = {
  people: { downloaded: 'leden opgehaald', 'rondoClub.created': 'leden aangemaakt', 'rondoClub.updated': 'leden bijgewerkt', synced: 'naar Laposta', 'photos.uploaded': 'foto’s geplaatst', 'photos.deleted': 'foto’s verwijderd' },
  teams: { 'download.teamCount': 'teams opgehaald', 'download.memberCount': 'teamlidmaatschappen', 'teams.synced': 'teams opgeslagen', 'teams.archived': 'teams gearchiveerd', 'workHistory.synced': 'leden verwerkt', 'playerHistory.synced': 'spelers bijgewerkt' },
  reverse: { synced: 'wijzigingen verstuurd', 'photos.synced': 'foto’s verstuurd', actionRequired: 'acties nodig' },
  functions: { 'download.total': 'leden gecontroleerd', 'commissies.synced': 'commissies verwerkt', 'freeFields.synced': 'ledenvelden verwerkt', 'workHistory.synced': 'functies verwerkt', 'capabilitySync.synced': 'rechten verwerkt' },
  'player-history': { 'history.downloaded': 'gegevens opgehaald', 'history.synced': 'leden verwerkt' },
  freescout: { total: 'klanten gecontroleerd', created: 'aangemaakt', updated: 'bijgewerkt', deleted: 'verwijderd' },
  'freescout-conversations': { 'download.totalConversations': 'gesprekken opgehaald', 'submit.created': 'activiteiten aangemaakt' },
  discipline: { 'download.caseCount': 'zaken opgehaald', 'sync.synced': 'verwerkt' },
  nikki: { 'rondoClub.updated': 'leden bijgewerkt' },
  twelve: { created: 'aangemaakt', updated: 'bijgewerkt' },
  sponsit: { 'download.contacts': 'contacten opgehaald', 'rondoClub.companies': 'bedrijven', 'rondoClub.people': 'personen', 'laposta.created': 'nieuw in Laposta', 'laposta.updated': 'bijgewerkt in Laposta' }
};
metrics['functions-full'] = metrics.functions;

// Sum writes, not repeated downloads of the same snapshot.
const writes = new Set([
  'rondoClub.created', 'rondoClub.updated', 'synced', 'photos.uploaded', 'photos.deleted',
  'photos.synced', 'teams.synced', 'teams.archived', 'playerHistory.synced',
  'created', 'updated', 'deleted', 'submit.created', 'laposta.created', 'laposta.updated'
]);

function results(run, totals) {
  let summary;
  try { summary = JSON.parse(run.summary_json); } catch { return ''; }
  const fields = metrics[run.pipeline];
  if (!fields || !summary) {
    return [run.total_created && `${run.total_created} aangemaakt`, run.total_updated && `${run.total_updated} bijgewerkt`].filter(Boolean).join(' · ');
  }
  return Object.entries(fields).flatMap(([key, label]) => {
    const value = key.split('.').reduce((obj, field) => obj?.[field], summary);
    if (!Number.isFinite(value) || value <= 0) return [];
    if (writes.has(key)) totals.set(label, (totals.get(label) || 0) + value);
    return [`${value.toLocaleString('nl-NL')} ${label}`];
  }).join(' · ');
}

function contactedSportlink(run) {
  let summary;
  try { summary = JSON.parse(run.summary_json); } catch { return false; }
  // Old runs did not record responses. Only confirmed syncs establish contact.
  return summary?.sportlinkContact === true ||
    (summary?.sportlinkContact === undefined && summary?.synced > 0);
}

function overview(date, { now = new Date(), load = getDailyRuns, logs = report } = {}) {
  const today = localDay.format(now);
  if (date === undefined) date = today;
  if (typeof date !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      shift(date, 0) !== date || date > today) return null;
  const end = shift(date, ((Date.parse(today) - Date.parse(date)) / 86400000) % 7);
  const dates = Array.from({ length: 7 }, (_, i) => shift(end, i - 6));
  const stats = logs(undefined, dates);
  const days = dates.map(key => ({
    key, label: shortDate.format(new Date(key)), auth: stats.find(row => row.dag === key),
    runs: 0, issues: 0, running: 0
  }));
  const groups = new Map();
  // Pad UTC bounds and classify by local start time, including both DST transitions.
  for (const run of load(shift(dates[0], -1), shift(end, 1))) {
    if (run.pipeline === 'reverse' && !contactedSportlink(run)) continue;
    const start = new Date(run.started_at);
    const startDay = localDay.format(start);
    const day = days.find(d => d.key === startDay);
    if (!day) continue;
    const issue = ['partial', 'failure'].includes(run.outcome) || run.total_failed > 0;
    day.runs++;
    if (issue) day.issues++;
    if (run.outcome === 'running') day.running++;
    if (day.key !== date) continue;
    const key = run.pipeline;
    if (!groups.has(key)) groups.set(key, {
      name: names[key] || PIPELINE_CONFIG[key]?.displayName || key, runs: [], issues: 0, active: 0, totals: new Map()
    });
    const group = groups.get(key);
    const text = results(run, group.totals);
    group.runs.push({ id: run.id, time: localTime.format(start), status: run.outcome, text, issue });
    if (issue) group.issues++;
    if (text) group.active++;
  }
  return {
    today, date, days, selected: days.find(d => d.key === date), label: fullDate.format(new Date(date)),
    previous: shift(date, -7), next: end === today ? null : shift(date, 7),
    groups: [...groups.values()].sort((a, b) => b.issues - a.issues || a.name.localeCompare(b.name, 'nl'))
  };
}
module.exports = { overview };
