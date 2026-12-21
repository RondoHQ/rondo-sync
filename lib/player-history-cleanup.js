'use strict';

const playerRoles = new Set([
  'teamspeler', 'aanvaller', 'verdediger', 'middenvelder', 'keeper',
  'zaterdag recreanten', 'zondag recranten', 'zondag recreanten'
]);

function normalize(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isOpenPlayer(row) {
  return row.is_current === true && !row.end_date && playerRoles.has(normalize(row.job_title));
}

// The roster signature contains no start dates and can't see text-only rows.
function needsPlayerHistoryCheck(history, teamIds) {
  const seen = new Set();
  for (const row of history) {
    if (!isOpenPlayer(row)) continue;
    if (row.entity_type === 'external_team' && row.start_date) return true;
    if (!teamIds.has(Number(row.team_id))) continue;
    const key = row.team_id + '|' + normalize(row.job_title);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

// Only collapse plain open rows when a single dated source stint is already
// represented. Preserve distinct source periods, notes, other roles and teams.
function removeDuplicatePlayers(history, source) {
  const remove = new Set();
  for (const entry of source) {
    if (!entry.team_id || !entry.start_date || !isOpenPlayer(entry)) continue;
    const sameRole = row => row.team_id === entry.team_id &&
      normalize(row.job_title) === normalize(entry.job_title);
    const open = history.filter(row => sameRole(row) && isOpenPlayer(row));
    if (open.length < 2) continue;
    const periods = source.filter(sameRole);
    if (periods.some(row => row.is_current && row.start_date !== entry.start_date)) continue;
    const matches = open.filter(row => row.start_date === entry.start_date);
    const keep = matches.find(row => row.description) || matches[0];
    if (!keep) continue;
    for (const row of open) {
      if (row === keep || row.description || row.team_name_text || row.entity_type) continue;
      if (periods.some(p => !p.is_current && p.start_date === row.start_date)) continue;
      remove.add(row);
    }
  }
  return history.filter(row => !remove.has(row));
}

// Match the exact Sportlink display label, including the playing day and
// season. A name alone never establishes the identity of a retired team.
function reconcilePlayerLabels(history, memberships, teamByLabel) {
  const aliases = new Map();
  const skip = new Set();
  const labelKey = (label, row) => JSON.stringify([normalize(label), normalize(row.job_title), row.start_date]);
  for (const { entry, label, base } of memberships) {
    if (!entry.start_date || !base || !playerRoles.has(normalize(entry.job_title))) continue;
    let target = entry;
    if (!entry.team_id && entry.end_date) {
      // An old club ID can disappear while the union team's dated row remains.
      // Suppress the fallback only if the exact ended period already exists.
      const id = teamByLabel.get(normalize(base));
      const ended = id && history.find(row => row.team_id === id && row.is_current === false &&
        row.start_date === entry.start_date && row.end_date === entry.end_date &&
        normalize(row.job_title) === normalize(entry.job_title));
      if (ended) {
        skip.add(entry);
        target = ended;
      }
    }
    const key = labelKey(label, entry);
    const prior = aliases.get(key);
    if (prior === undefined) aliases.set(key, target);
    else if (!prior || prior.team_id !== target.team_id || prior.end_date !== target.end_date ||
      prior.is_current !== target.is_current) aliases.set(key, null);
  }

  let reconciled = 0;
  const promoted = new Set();
  const rows = history.flatMap(row => {
    if (row.team_id || row.entity_type !== 'external_team' || !isOpenPlayer(row)) return [row];
    const target = aliases.get(labelKey(row.team_name_text, row));
    if (!target?.team_id) return [row];
    const key = labelKey(target.team_id, row);
    const existing = promoted.has(key) || history.some(other => other.team_id === target.team_id &&
      other.start_date === row.start_date && normalize(other.job_title) === normalize(row.job_title));
    if (existing && row.description) return [row];
    reconciled++;
    if (existing) return [];
    promoted.add(key);
    return [{ ...row, team_id: target.team_id, team_name_text: '', entity_type: '' }];
  });
  return { rows, reconciled, skip };
}

module.exports = { needsPlayerHistoryCheck, removeDuplicatePlayers, reconcilePlayerLabels };
