require('dotenv/config');

const Database = require('better-sqlite3');
const client = require('../lib/laposta-client');
const { DEFAULT_DB_PATH, getLatestSportlinkSnapshot, openDb, recordAutomaticUnsubscription } = require('../lib/laposta-db');
const { normalizeEmail, buildChildFullName } = require('../lib/parent-dedupe');

const normalizeName = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
const ownEmails = member => [member.Email, member.EmailAlternative].map(normalizeEmail).filter(Boolean);
const sourceName = member => normalizeName([member.FirstName, member.Infix, member.LastName].filter(Boolean).join(' '));
const remoteName = member => normalizeName([
  member.custom_fields?.voornaam, member.custom_fields?.tussenvoegsel, member.custom_fields?.achternaam
].filter(Boolean).join(' '));

function readSource() {
  const db = new Database(DEFAULT_DB_PATH, { readonly: true, fileMustExist: true });
  try {
    const snapshot = getLatestSportlinkSnapshot(db);
    return snapshot ? JSON.parse(snapshot.results_json) : null;
  } finally {
    db.close();
  }
}

function validateSource(source, now = Date.now()) {
  const observed = Date.parse(source?.ObservedAt);
  if (source?.SourceComplete !== true || !Array.isArray(source.Members) || !source.Members.length
      || source.Members.some(member => !member?.PublicPersonId || !Object.hasOwn(member, 'Email')
        || !Object.hasOwn(member, 'EmailAlternative'))
      || new Set(source.Members.map(member => member.PublicPersonId)).size !== source.Members.length
      || !Number.isFinite(observed) || observed > now + 60000 || now - observed > 3600000) {
    throw new Error('Stale-identity cleanup requires a complete, unique Sportlink snapshot less than one hour old');
  }
}

/** Only retire an obsolete child identity when both child and mailbox retain correct active entries. */
function buildStaleIdentityPlan(source, lists, emailFilter) {
  const people = new Map(source.Members.map(member => [member.PublicPersonId, member]));
  const rows = lists.flatMap(list => list.members.map(member => ({ listIndex: list.index, listId: list.listId, member })));
  const active = rows.filter(row => row.member.state === 'active' && row.member.member_id);
  return active.filter(row => {
    const { member } = row;
    const email = normalizeEmail(member.email);
    if (!email || (emailFilter && email !== normalizeEmail(emailFilter))) return false;
    const person = people.get(member.custom_fields?.relatiecode);
    if (!person || !sourceName(person) || remoteName(member) !== sourceName(person) || ownEmails(person).includes(email)) return false;

    // A source address change alone is insufficient: the correct destination must already be active.
    const replacement = active.some(other => ownEmails(person).includes(normalizeEmail(other.member.email))
      && other.member.custom_fields?.relatiecode === person.PublicPersonId
      && remoteName(other.member) === sourceName(person));
    if (!replacement) return false;

    const parentNames = new Set(source.Members.flatMap(child => [1, 2]
      .filter(number => normalizeEmail(child[`EmailAddressParent${number}`]) === email)
      .map(number => normalizeName(child[`NameParent${number}`])).filter(Boolean)));
    return active.some(other => {
      if (normalizeEmail(other.member.email) !== email) return false;
      const owner = people.get(other.member.custom_fields?.relatiecode);
      if (owner) return ownEmails(owner).includes(email) && remoteName(other.member) === sourceName(owner);
      return !other.member.custom_fields?.relatiecode && parentNames.size === 1
        && parentNames.has(remoteName(other.member));
    });
  });
}

// A legacy parent copy can have a child's birthday even without a relation code.
// Require a second, correct active identity for the same adult and mailbox.
function buildParentBirthdayPlan(source, lists, emailFilter) {
  const active = lists.flatMap(list => list.members
    .filter(member => member.state === 'active' && member.member_id)
    .map(member => ({ listIndex: list.index, listId: list.listId, member })));
  return active.filter(({ member }) => {
    const email = normalizeEmail(member.email);
    const fields = member.custom_fields;
    const birthday = fields?.geboortedatum?.slice(0, 10);
    if (!email || (emailFilter && email !== normalizeEmail(emailFilter)) || !birthday || !fields.oudervan) return false;
    const owners = source.Members.filter(person => ownEmails(person).includes(email));
    if (owners.length !== 1) return false;
    const [owner] = owners;
    const name = sourceName(owner);
    if (!name || remoteName(member) !== name || !owner.DateOfBirth || owner.DateOfBirth === birthday) return false;
    const children = fields.oudervan.split(',').map(normalizeName);
    const inherited = source.Members.some(child => child.DateOfBirth === birthday
      && (!fields.relatiecode || fields.relatiecode === child.PublicPersonId)
      && !ownEmails(child).includes(email) && sourceName(child) !== name
      && children.includes(normalizeName(buildChildFullName(child)))
      && [1, 2].some(n => normalizeEmail(child[`EmailAddressParent${n}`]) === email));
    return inherited && active.some(({ member: other }) =>
      normalizeEmail(other.email) === email && remoteName(other) === name
      && other.custom_fields?.relatiecode === owner.PublicPersonId
      && other.custom_fields.geboortedatum?.slice(0, 10) === owner.DateOfBirth);
  }).map(row => ({ ...row, action: 'clear-birthday' }));
}

function cleanupPlan(source, lists, email, birthdaysOnly) {
  const birthdays = buildParentBirthdayPlan(source, lists, email);
  return birthdaysOnly ? birthdays : [...birthdays, ...buildStaleIdentityPlan(source, lists, email)];
}

async function clearParentBirthday(api, row) {
  let writeError;
  try {
    await api.updateMember(row.listId, row.member.member_id, { custom_fields: { geboortedatum: '' } });
  } catch (error) {
    writeError = error;
  }
  const confirmed = (await api.fetchMembers(row.listId, 'active')).some(member =>
    member.member_id === row.member.member_id && member.state === 'active'
    && normalizeEmail(member.email) === normalizeEmail(row.member.email)
    && remoteName(member) === remoteName(row.member)
    && member.custom_fields?.geboortedatum === '');
  if (!confirmed) throw writeError || new Error('Laposta did not confirm birthday removal');
}

async function syncStaleLapostaIdentities(options = {}) {
  const { apply = false, email, logger, dependencies = {} } = options;
  const api = { ...client, ...dependencies };
  const loadSource = dependencies.readSource || readSource;
  const stats = { candidates: 0, birthdaysCleared: 0, unsubscribed: 0, results: [], errors: [] };
  let db;
  try {
    const source = loadSource();
    // A long submission can outlive its source snapshot. Defer this optional
    // reconciliation so the existing former-member step can refresh its sources.
    if (options.deferStaleSource && Date.now() - Date.parse(source?.ObservedAt) > 3600000) {
      stats.skipped = 'Sportlink snapshot is older than one hour';
      logger?.log?.(`Stale Laposta identities: cleanup deferred (${stats.skipped})`);
      return stats;
    }
    validateSource(source);
    const lists = [];
    for (let index = 1; index <= 4; index++) {
      const { listId } = api.getListConfig(index);
      if (listId) lists.push({ index, listId, members: await api.fetchMembers(listId, 'active') });
    }
    validateSource(source);
    const plan = cleanupPlan(source, lists, email, options.birthdaysOnly);
    stats.candidates = plan.length;
    if (!apply) {
      stats.results = plan.map(row => ({ listIndex: row.listIndex, email: row.member.email,
        memberId: row.member.member_id, name: remoteName(row.member), action: row.action || 'unsubscribe', state: 'proposed' }));
      return stats;
    }
    if (!plan.length) return stats;
    for (const row of plan) {
      try {
        // Re-read the source and every involved list before each write. Concurrent changes fail closed.
        const currentSource = loadSource();
        validateSource(currentSource);
        if (JSON.stringify(currentSource) !== JSON.stringify(source)) throw new Error('Sportlink snapshot changed during cleanup');
        const currentLists = [];
        for (const list of lists) currentLists.push({ ...list, members: await api.fetchMembers(list.listId, 'active') });
        validateSource(currentSource);
        if (JSON.stringify(loadSource()) !== JSON.stringify(currentSource)) throw new Error('Sportlink snapshot changed during cleanup');
        const current = cleanupPlan(currentSource, currentLists, email, options.birthdaysOnly)
          .find(candidate => candidate.action === row.action && candidate.listId === row.listId && candidate.member.member_id === row.member.member_id
            && normalizeEmail(candidate.member.email) === normalizeEmail(row.member.email)
            && remoteName(candidate.member) === remoteName(row.member)
            && candidate.member.custom_fields?.geboortedatum === row.member.custom_fields?.geboortedatum
            && candidate.member.custom_fields?.relatiecode === row.member.custom_fields?.relatiecode);
        if (!current) throw new Error('Laposta identity or its replacement changed during cleanup');
        if (current.action === 'clear-birthday') {
          await clearParentBirthday(api, current);
          stats.birthdaysCleared++;
          stats.results.push({ listIndex: row.listIndex, email: row.member.email, memberId: row.member.member_id, state: 'birthday-cleared' });
          continue;
        }
        db ??= (dependencies.openDb || openDb)();
        (dependencies.recordAutomaticUnsubscription || recordAutomaticUnsubscription)(
          db, row.listIndex, row.listId, current.member, 'stale-identity-cleanup'
        );
        let writeError;
        try {
          await api.updateMember(row.listId, row.member.member_id, { state: 'unsubscribed' });
        } catch (error) {
          writeError = error; // Do not replay an uncertain write; verify its actual result.
        }
        const confirmed = (await api.fetchMembers(row.listId, 'unsubscribed')).some(member =>
          member.member_id === row.member.member_id && normalizeEmail(member.email) === normalizeEmail(row.member.email)
          && member.state === 'unsubscribed');
        if (!confirmed) throw writeError || new Error('Laposta did not confirm unsubscribe');
        stats.unsubscribed++;
        stats.results.push({ listIndex: row.listIndex, email: row.member.email, memberId: row.member.member_id, state: 'unsubscribed' });
      } catch (error) {
        stats.errors.push({ email: row.member.email, message: error.message, system: 'stale-identities-laposta' });
        break;
      }
    }
    logger?.log?.(`Stale Laposta identities: ${stats.unsubscribed} unsubscribes and ${stats.birthdaysCleared} birthday removals verified`);
  } catch (error) {
    stats.errors.push({ message: error.message, system: 'stale-identities-laposta' });
  } finally {
    db?.close();
  }
  return stats;
}

module.exports = { validateSource, buildStaleIdentityPlan, syncStaleLapostaIdentities };
