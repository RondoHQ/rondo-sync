#!/usr/bin/env node
require('dotenv/config');

const { SportlinkSession } = require('../lib/sportlink-session');
const { SportlinkApi } = require('../lib/sportlink-api');
const { fetchMemberSearchData } = require('../steps/download-member-search');
const { openDb: openLapostaDb, getLatestSportlinkResults } = require('../lib/laposta-db');
const {
  openDb: openRondoClubDb,
  getMemberFreeFieldsByKnvbId,
  getMemberInvoiceDataByKnvbId,
  getFreeFieldMappings,
  upsertMembers,
  adoptParentMappingsForMembers,
  upsertParents,
  getParentsNeedingSync,
  updateSyncState,
  updateVolunteerStatus,
  getMemberFunctions,
  getMemberCommittees,
  getAllCommissies,
  upsertMemberFunctions,
  upsertMemberCommittees,
  upsertMemberFreeFields,
  upsertMemberInvoiceData,
  updatePhotoState
} = require('../lib/rondo-club-db');
const { preparePerson } = require('../steps/prepare-rondo-club-members');
const { runPrepare: runPrepareParents } = require('../steps/prepare-rondo-club-parents');
const { syncParent, logFinancialBlockActivity } = require('../steps/submit-rondo-club-sync');
const { rondoClubRequest } = require('../lib/rondo-club-client');
const { resolveFieldConflicts } = require('../lib/conflict-resolver');
const { TRACKED_FIELDS } = require('../lib/sync-origin');
const { applyCanonicalResolution, toBooleanFlag } = require('../lib/canonical-fields');
const { extractFieldValue } = require('../lib/detect-rondo-club-changes');
const { syncCommissieWorkHistoryForMember } = require('../steps/submit-rondo-club-commissie-work-history');
const { runSync: runPlayerHistorySync, syncSingleMember: syncSinglePlayerHistory } = require('../steps/submit-rondo-club-player-history');
const { downloadPhotoFromUrl } = require('../lib/photo-utils');
const { uploadPhotoToRondoClub, findPhotoFile } = require('../steps/upload-photos-to-rondo-club');
const fs = require('fs/promises');
const path = require('path');

const {
  fetchMemberGeneralData,
  fetchMemberFunctions,
  fetchMemberTeamMemberships,
  fetchMemberDataFromOtherPage,
  fetchMemberFinancialData,
  parseFunctionsResponse
} = require('../steps/download-functions-from-sportlink');

/**
 * Extract tracked field values from member data
 */
function extractTrackedFieldValues(data) {
  const values = {};
  for (const field of TRACKED_FIELDS) {
    values[field] = extractFieldValue(data, field);
  }
  return values;
}

/**
 * Apply conflict resolutions to update payload
 */
function applyResolutions(originalData, resolutions) {
  const resolvedData = JSON.parse(JSON.stringify(originalData));
  if (!resolvedData.fields) resolvedData.fields = {};

  for (const [field, resolution] of resolutions.entries()) {
    applyCanonicalResolution(resolvedData.fields, field, resolution.value);
  }
  return resolvedData;
}

function isRetryableMembershipFetchError(error) {
  if (error?.status === 401) return true;
  const message = String(error?.message || '').toLowerCase();
  return (
    message.includes('non-json') ||
    message.includes('json parse') ||
    message.includes('memberteams request failed') ||
    message.includes('failed to fetch') ||
    message.includes('timeout') ||
    message.includes('http 401')
  );
}

/**
 * Overlay fresh /general values on a complete SearchMembers record.
 * The /general response omits fields such as KernelGameActivities
 * and AgeClassDescription; keeping the search values prevents an individual
 * refresh from turning an incomplete response into destructive empty values.
 */
function mergeFreshMemberData(snapshotMember, freshMemberData) {
  return {
    ...(snapshotMember || {}),
    ...(freshMemberData || {})
  };
}

/**
 * Fetch fresh data from Sportlink for a single member
 * This includes functions, committees, and free fields (VOG, FreeScout ID, etc.)
 */
async function fetchFreshDataFromSportlink(knvbId, db, options = {}) {
  const { verbose = false } = options;
  const log = verbose ? console.log : () => {};

  log('Fetching fresh data from Sportlink (direct API, browser fallback)...');

  const logger = {
    log: verbose ? console.log : () => {},
    verbose: verbose ? console.log : () => {},
    error: console.error
  };

  // Direct Sportlink API is the default; the browser session is created lazily
  // only when a read needs the fallback path.
  const api = new SportlinkApi({ log: m => logger.verbose(m) });
  let session = null;
  const browserPage = async () => {
    session = session || new SportlinkSession({ logger });
    return session.getPage();
  };
  const fetchVia = async (label, directFn, browserFn) => {
    try {
      return await directFn();
    } catch (err) {
      log(`  ${label}: direct failed (${err.message}); falling back to browser...`);
      return await browserFn(await browserPage());
    }
  };

  try {
    log('Sportlink session ready');

    // /general omits game activity and age class. Refresh the exact member's
    // complete search record before any writes instead of reusing the bulk snapshot.
    const searchMember = await fetchVia('member search',
      () => fetchMemberSearchData(null, knvbId, logger),
      (page) => fetchMemberSearchData(page, knvbId, logger, { session }));

    // Fetch general member data (person, communication, address, parental info)
    log(`Fetching general data for ${knvbId}...`);
    const generalData = await fetchVia('general data',
      () => fetchMemberGeneralData(api, knvbId, logger),
      (page) => fetchMemberGeneralData(page, knvbId, logger));
    if (generalData && generalData.PublicPersonId !== knvbId) {
      throw new Error(`General data identity does not match ${knvbId}`);
    }
    const memberData = mergeFreshMemberData(searchMember, generalData);

    if (memberData) {
      log(`  Name: ${memberData.FirstName} ${memberData.Infix || ''} ${memberData.LastName}`);
      log(`  Email: ${memberData.Email || 'none'}`);
    }

    // Fetch functions
    log(`Fetching functions for ${knvbId}...`);
    const functionsData = await fetchVia('functions',
      () => fetchMemberFunctions(api, knvbId, logger),
      (page) => fetchMemberFunctions(page, knvbId, logger));

    let functions = [];
    let committees = [];

    if (functionsData) {
      const parsed = parseFunctionsResponse(functionsData, knvbId);
      functions = parsed.functions;
      committees = parsed.committees;
      log(`  Found ${functions.length} functions, ${committees.length} committees`);
    }

    // Fetch free fields (Other tab)
    log(`Fetching free fields (Other tab) for ${knvbId}...`);
    const freeFieldsData = await fetchVia('free fields',
      () => fetchMemberDataFromOtherPage(api, knvbId, logger),
      (page) => fetchMemberDataFromOtherPage(page, knvbId, logger));

    if (freeFieldsData) {
      log(`  FreeScout ID: ${freeFieldsData.freescout_id || 'none'}`);
      log(`  VOG datum: ${freeFieldsData.vog_datum || 'none'}`);
      log(`  Financial block: ${freeFieldsData.has_financial_block}`);
      log(`  Photo: ${freeFieldsData.photo_url ? 'yes' : 'no'}`);
    }

    // Fetch financial/invoice data
    log(`Fetching financial data for ${knvbId}...`);
    let invoiceData = null;
    try {
      invoiceData = await fetchMemberFinancialData(api, knvbId, logger);
      if (invoiceData) {
        upsertMemberInvoiceData(db, [invoiceData]);
        log(`  Invoice email: ${invoiceData.invoice_email || 'none'}`);
      } else {
        log('  No financial data captured');
      }
    } catch (error) {
      log(`  Warning: Could not fetch financial data: ${error.message}`);
    }

    // Fetch memberships (for player history sync) in the same authenticated browser session.
    // This endpoint occasionally returns an HTML login page when sessions race/expire.
    let teamMemberships = [];
    log(`Fetching memberships for ${knvbId}...`);
    try {
      teamMemberships = await fetchMemberTeamMemberships(api, knvbId, logger);
    } catch (error) {
      if (!isRetryableMembershipFetchError(error)) {
        throw error;
      }

      log(`  Membership fetch failed (${error.message}). Re-authenticating and retrying once via browser...`);
      const page = await browserPage();
      try {
        await session.relogin();
        teamMemberships = await fetchMemberTeamMemberships(page, knvbId, logger);
      } catch (retryError) {
        log(`  Membership fetch still failing after retry: ${retryError.message}`);
        log('  Continuing individual sync without fresh memberships (player history unchanged this run).');
        teamMemberships = [];
      }
    }
    log(`  Membership rows: ${teamMemberships.length}`);

    // Store to database.
    // Always clear existing rows when we got a functions response, even if parsed arrays are empty.
    // This prevents stale active memberships from surviving when Sportlink returns no current rows.
    if (functionsData) {
      db.prepare('DELETE FROM sportlink_member_functions WHERE knvb_id = ?').run(knvbId);
      if (functions.length > 0) {
        upsertMemberFunctions(db, functions);
      }
    }

    if (functionsData) {
      db.prepare('DELETE FROM sportlink_member_committees WHERE knvb_id = ?').run(knvbId);
      if (committees.length > 0) {
        upsertMemberCommittees(db, committees);
      }
    }

    if (freeFieldsData) {
      // Update or insert free fields for this member
      upsertMemberFreeFields(db, [freeFieldsData]);
    }

    // Download photo while signed CDN URL is still fresh
    const photosDir = path.join(process.cwd(), 'photos');
    let photoDownload = null;

    if (freeFieldsData?.photo_url) {
      logger.verbose(`Downloading photo for ${knvbId}...`);
      try {
        await fs.mkdir(photosDir, { recursive: true });
        photoDownload = await downloadPhotoFromUrl(freeFieldsData.photo_url, knvbId, photosDir, logger);
        if (photoDownload.success) {
          logger.verbose(`Photo downloaded: ${photoDownload.bytes} bytes to ${photoDownload.path}`);
        } else {
          logger.verbose(`Photo download did not succeed for ${knvbId}`);
        }
      } catch (error) {
        logger.error(`Photo download failed for ${knvbId}: ${error.message}`);
        photoDownload = { success: false, error: error.message };
      }
    } else {
      logger.verbose(`No photo URL available for ${knvbId}`);
    }

    return {
      success: true,
      memberData,
      functions,
      committees,
      freeFields: freeFieldsData,
      invoiceData,
      teamMemberships,
      photoDownload
    };

  } finally {
    if (session) {
      await session.close();
      log('Browser closed');
    }
  }
}

/**
 * Sync functions/commissie work history for a single member
 */
async function syncFunctionsForMember(knvbId, rondoClubId, db, memberFunctions, memberCommittees, options = {}) {
  const { verbose = false, force = false } = options;
  const log = verbose ? console.log : () => {};

  // Build commissie map
  const commissies = getAllCommissies(db);
  const commissieMap = new Map(commissies.map(c => [c.commissie_name, c.rondo_club_id]));

  if (commissies.length === 0) {
    log('No commissies found in database. Run functions sync first.');
    if (memberFunctions.length || memberCommittees.length) return { synced: false, added: 0, ended: 0, error: 'Missing commissie mappings' };
  }

  // Build current commissies list from functions and committees
  const currentCommissies = [];

  // Functions go to "Verenigingsbreed"
  for (const func of memberFunctions) {
    currentCommissies.push({
      commissie_name: 'Verenigingsbreed',
      role_name: func.function_description,
      is_active: func.is_active === 1,
      relation_start: func.relation_start,
      relation_end: func.relation_end
    });
  }

  // Committees go to their respective commissie
  for (const comm of memberCommittees) {
    currentCommissies.push({
      commissie_name: comm.committee_name,
      role_name: comm.role_name,
      is_active: comm.is_active === 1,
      relation_start: comm.relation_start,
      relation_end: comm.relation_end
    });
  }

  if (currentCommissies.length === 0) {
    log('No current functions or committees found; syncing to end previously tracked memberships if needed');
  }

  if (currentCommissies.some(item => !commissieMap.get(item.commissie_name) || !item.role_name)) {
    return { synced: false, added: 0, ended: 0, error: 'Incomplete function/commissie mapping' };
  }

  log(`Syncing ${currentCommissies.length} function(s)/committee(s) for ${knvbId}`);

  try {
    const result = await syncCommissieWorkHistoryForMember(
      { knvb_id: knvbId, rondo_club_id: rondoClubId },
      currentCommissies,
      db,
      commissieMap,
      { verbose },
      force
    );

    return {
      success: ['updated', 'unchanged'].includes(result.action),
      synced: result.action === 'updated',
      added: result.added || 0,
      ended: result.ended || 0
    };
  } catch (error) {
    console.error(`Error syncing functions for ${knvbId}: ${error.message}`);
    return { synced: false, added: 0, ended: 0, error: error.message };
  }
}

/**
 * Sync parent records linked to a specific member KNVB ID.
 * This keeps parent/sibling links fresh during individual member sync.
 */
async function syncParentsForMember(knvbId, db, options = {}) {
  const { verbose = false, freshMemberData = null } = options;
  const log = verbose ? console.log : () => {};

  const prepared = await runPrepareParents({
    verbose,
    memberOverrides: freshMemberData ? [freshMemberData] : []
  });
  if (!prepared.success) {
    return { synced: 0, created: 0, updated: 0, total: 0, errors: [{ message: prepared.error || 'Prepare parents failed' }] };
  }

  upsertParents(db, prepared.parents);
  const allParents = getParentsNeedingSync(db, true);
  const memberParents = allParents.filter(parent => Array.isArray(parent.childKnvbIds) && parent.childKnvbIds.includes(knvbId));

  if (memberParents.length === 0) {
    return { synced: 0, created: 0, updated: 0, total: 0, errors: [] };
  }

  const rows = db.prepare('SELECT knvb_id, rondo_club_id FROM rondo_club_members WHERE rondo_club_id IS NOT NULL').all();
  const knvbIdToRondoClubId = new Map(rows.map(row => [row.knvb_id, row.rondo_club_id]));

  const result = { synced: 0, created: 0, updated: 0, total: memberParents.length, errors: [], results: [] };

  for (const parent of memberParents) {
    try {
      const syncResult = await syncParent(parent, db, knvbIdToRondoClubId, { verbose, strictParentLinks: options.strictParentLinks });
      result.results.push({ email: parent.email, ...syncResult });
      result.synced++;
      if (syncResult.action === 'created') result.created++;
      if (syncResult.action === 'updated') result.updated++;
    } catch (error) {
      result.errors.push({ email: parent.email, message: error.message });
    }
  }

  if (result.synced > 0) {
    log(`Parents: ${result.synced}/${result.total} synced (${result.created} created, ${result.updated} updated)`);
  }

  return result;
}

/**
 * Sync a single person by KNVB ID
 */
async function syncIndividual(knvbId, options = {}) {
  const { verbose = false, force = true, dryRun = false, skipFunctions = false, fetch = false } = options;
  const log = verbose ? console.log : () => {};

  // Open databases
  const lapostaDb = openLapostaDb();
  const rondoClubDb = openRondoClubDb();

  try {
    // Fetch fresh data from Sportlink if requested
    let freshMemberData = null;
    let freshTeamMemberships = null;
    let fetchResult = null;
    if (fetch) {
      console.log('Fetching fresh data from Sportlink...');
      fetchResult = await fetchFreshDataFromSportlink(knvbId, rondoClubDb, { verbose });
      if (!fetchResult.success) {
        console.error('Failed to fetch data from Sportlink');
        return { success: false, error: 'Failed to fetch from Sportlink' };
      }
      freshMemberData = fetchResult.memberData;
      freshTeamMemberships = Array.isArray(fetchResult.teamMemberships) ? fetchResult.teamMemberships : null;
      console.log('Fresh data fetched successfully');
    }

    // Fresh fetches include a targeted SearchMembers result. The stored full
    // snapshot remains the source for runs without --fetch.
    const resultsJson = getLatestSportlinkResults(lapostaDb);
    let snapshotMember = null;
    if (resultsJson) {
      const data = JSON.parse(resultsJson);
      const members = data.Members || data;
      snapshotMember = members.find(m => m.PublicPersonId === knvbId) || null;
    }

    let member;
    if (freshMemberData) {
      member = mergeFreshMemberData(snapshotMember, freshMemberData);
      log(`Using fresh data: ${member.FirstName} ${member.Infix || ''} ${member.LastName}`);
    } else {
      if (!resultsJson) {
        console.error('No Sportlink data found. Run download-data-from-sportlink.js first.');
        return { success: false, error: 'No Sportlink data' };
      }

      member = snapshotMember;
      if (!member) {
        console.error(`Member with KNVB ID "${knvbId}" not found in Sportlink data`);
        return { success: false, error: 'Member not found' };
      }

      log(`Found member: ${member.FirstName} ${member.Infix || ''} ${member.LastName}`);
    }

    // Get free fields for this member (now includes freshly fetched data if --fetch was used)
    const freeFields = getMemberFreeFieldsByKnvbId(rondoClubDb, knvbId);
    const freeFieldMappings = getFreeFieldMappings(rondoClubDb);
    log(`Free fields: ${JSON.stringify(freeFields)}`);

    // Get invoice data for this member (populated by --fetch or previous bulk sync)
    const invoiceData = getMemberInvoiceDataByKnvbId(rondoClubDb, knvbId);
    log(`Invoice data: ${invoiceData ? 'found' : 'none'}`);

    // Prepare the person data
    const prepared = preparePerson(member, freeFields, invoiceData, freeFieldMappings, {
      logger: { log: console.log }
    });
    log(`Prepared data for ${prepared.knvb_id}`);

    // Upsert to tracking database to get current state
    const [trackedMember] = upsertMembers(rondoClubDb, [prepared]);
    const sourceHash = trackedMember.source_hash;
    const parentPreparation = await runPrepareParents({
      verbose,
      memberOverrides: freshMemberData ? [freshMemberData] : []
    });
    if (!parentPreparation.success) {
      console.error('Could not refresh parent identities before member sync');
      return { success: false, error: parentPreparation.error || 'Parent preparation failed' };
    }
    upsertParents(rondoClubDb, parentPreparation.parents);

    const transitions = adoptParentMappingsForMembers(rondoClubDb, [prepared.knvb_id]);
    for (const transition of transitions.adopted) {
      log(`Reusing parent person ${transition.rondo_club_id} for this new member`);
    }
    if (transitions.ambiguous.length > 0) {
      console.error('Parent-to-member match was ambiguous; member creation was blocked');
      return { success: false, error: 'Ambiguous parent-to-member transition' };
    }

    // Get rondo_club_id from database
    const stmt = rondoClubDb.prepare('SELECT rondo_club_id FROM rondo_club_members WHERE knvb_id = ?');
    const row = stmt.get(knvbId);
    const rondoClubId = row?.rondo_club_id;

    log(`Rondo Club ID: ${rondoClubId || 'none (will create)'}`);

    // Get functions data for dry run display
    const memberFunctions = getMemberFunctions(rondoClubDb, knvbId);
    const memberCommittees = getMemberCommittees(rondoClubDb, knvbId);

    if (dryRun) {
      console.log('\n=== DRY RUN - No changes will be made ===');
      console.log(`KNVB ID: ${knvbId}`);
      console.log(`Rondo Club ID: ${rondoClubId || '(will create new)'}`);
      console.log(`Name: ${prepared.data.fields.first_name} ${prepared.data.fields.last_name}`);
      console.log(`Email: ${prepared.email || 'none'}`);
      console.log('\nData to sync:');
      console.log(JSON.stringify(prepared.data, null, 2));

      if (!skipFunctions) {
        console.log('\nFunctions (Verenigingsbreed):');
        if (memberFunctions.length === 0) {
          console.log('  (none)');
        } else {
          memberFunctions.forEach(f => {
            console.log(`  - ${f.function_description} (${f.is_active ? 'active' : 'inactive'})`);
          });
        }

        console.log('\nCommittee memberships:');
        if (memberCommittees.length === 0) {
          console.log('  (none)');
        } else {
          memberCommittees.forEach(c => {
            console.log(`  - ${c.committee_name}: ${c.role_name || '(no role)'} (${c.is_active ? 'active' : 'inactive'})`);
          });
        }
      }

      // Invoice data
      console.log('\nInvoice data:');
      if (invoiceData) {
        if (invoiceData.invoice_email) console.log(`  Email: ${invoiceData.invoice_email}`);
        if (invoiceData.invoice_external_code) console.log(`  Reference: ${invoiceData.invoice_external_code}`);
        if (invoiceData.invoice_address_is_default === 0) {
          console.log(`  Custom address: ${invoiceData.invoice_street || ''} ${invoiceData.invoice_house_number || ''}, ${invoiceData.invoice_postal_code || ''} ${invoiceData.invoice_city || ''}`);
        } else {
          console.log('  Address: (default - same as home address)');
        }
      } else {
        console.log('  (none - run functions sync with --with-invoice first, or use --fetch)');
      }

      // Financial block and volunteer status
      console.log('\nFinancial/volunteer status:');
      console.log(`  Financial block: ${prepared.data.fields['financiele_blokkade'] ? 'YES' : 'no'}`);
      if (rondoClubId) {
        console.log('  Volunteer status: (available after sync - stored in Rondo Club)');
      } else {
        console.log('  Volunteer status: (will be captured on first sync)');
      }

      // Photo status
      console.log('\nPhoto:');
      console.log(`  Available: ${freeFields?.photo_url ? 'yes' : 'no'}`);
      if (freeFields?.photo_date) console.log(`  Photo date: ${freeFields.photo_date}`);

      return { success: true, action: 'dry-run' };
    }

    // Perform the sync
    if (rondoClubId) {
      // UPDATE existing person
      log(`Updating existing person: ${rondoClubId}`);

      // Get existing person for conflict resolution
      let existingData = null;
      try {
        const existing = await rondoClubRequest(`wp/v2/people/${rondoClubId}`, 'GET', null, { verbose });
        existingData = existing.body;
      } catch (e) {
        if (e.message?.includes('404')) {
          console.log(`Person ${rondoClubId} no longer exists in Rondo Club - will create new`);
          // Fall through to create
        } else {
          throw e;
        }
      }

      if (existingData) {
        // Resolve conflicts
        let updateData = prepared.data;
        const sportlinkData = extractTrackedFieldValues(prepared.data);
        const rondoClubData = extractTrackedFieldValues(existingData);

        const resolution = resolveFieldConflicts(
          { knvb_id: knvbId, source_hash: sourceHash },
          sportlinkData,
          rondoClubData,
          rondoClubDb
        );

        if (resolution.conflicts.length > 0) {
          console.log(`Resolved ${resolution.conflicts.length} conflict(s):`);
          resolution.conflicts.forEach(c => {
            console.log(`  - ${c.field}: ${c.winner} wins (${c.reason})`);
          });
          updateData = applyResolutions(prepared.data, resolution.resolutions);
        }

        // Preserve existing addresses if Sportlink has no address data
        // This prevents individual sync from clearing addresses when Sportlink data is incomplete
        if (updateData.fields.addresses && updateData.fields.addresses.length === 0 &&
            existingData.fields && existingData.fields.addresses && existingData.fields.addresses.length > 0) {
          log('Preserving existing addresses (Sportlink has no address data)');
          updateData.fields.addresses = existingData.fields.addresses;
        }

        await rondoClubRequest(`wp/v2/people/${rondoClubId}`, 'PUT', updateData, { verbose });
        updateSyncState(rondoClubDb, knvbId, sourceHash, rondoClubId);

        // Capture volunteer status from Rondo Club
        const volunteerStatus = toBooleanFlag(existingData.fields?.['huidig_vrijwilliger']) ? 1 : 0;
        updateVolunteerStatus(rondoClubDb, knvbId, volunteerStatus);

        // Compare financial block status and log activity if changed
        const previousBlockStatus = existingData.fields?.['financiele_blokkade'] || false;
        const newBlockStatus = prepared.data.fields?.['financiele_blokkade'] || false;
        if (previousBlockStatus !== newBlockStatus) {
          await logFinancialBlockActivity(rondoClubId, newBlockStatus, { verbose });
        }

        console.log(`Updated person ${rondoClubId} (${prepared.data.fields.first_name} ${prepared.data.fields.last_name})`);

        // Sync functions/commissie work history
        if (!skipFunctions) {
          const functionsResult = await syncFunctionsForMember(knvbId, rondoClubId, rondoClubDb, memberFunctions, memberCommittees, { verbose, force });
          if (functionsResult.synced) {
            console.log(`  Functions: ${functionsResult.added} added, ${functionsResult.ended} ended`);
          }
        }

        // Also sync linked parents so family relationships stay current.
        const parentResult = await syncParentsForMember(knvbId, rondoClubDb, { verbose, freshMemberData });
        if (parentResult.errors.length > 0) {
          console.log(`  Parent sync errors: ${parentResult.errors.length}`);
          parentResult.errors.forEach(e => console.log(`    - ${e.email || 'unknown'}: ${e.message}`));
        }

        const playerHistoryResult = freshTeamMemberships
          ? await syncSinglePlayerHistory({
            db: rondoClubDb,
            knvbId,
            rondoClubId,
            teamRows: freshTeamMemberships,
            verbose
          })
          : await runPlayerHistorySync({ verbose, knvbIds: [knvbId] });
        if (playerHistoryResult.errors.length > 0) {
          console.log(`  Player history sync errors: ${playerHistoryResult.errors.length}`);
          playerHistoryResult.errors.forEach(e => console.log(`    - ${e.knvb_id || knvbId}: ${e.message}`));
        } else if (playerHistoryResult.created > 0 || playerHistoryResult.reconciled > 0) {
          console.log(`  Player history: ${playerHistoryResult.created || 0} added, ${playerHistoryResult.reconciled || 0} reconciled`);
        }

        // Photo upload (non-critical — failures logged but not propagated)
        if (fetch && fetchResult?.photoDownload?.success) {
          try {
            const photosDir = path.join(process.cwd(), 'photos');
            const photoFile = await findPhotoFile(knvbId, photosDir);
            if (photoFile.found) {
              await uploadPhotoToRondoClub(rondoClubId, photoFile.path, { verbose });
              updatePhotoState(rondoClubDb, knvbId, 'synced');
              console.log('  Photo: uploaded successfully');
            } else {
              console.log('  Photo: skipped (file not found after download)');
            }
          } catch (error) {
            console.log(`  Photo: upload failed: ${error.message}`);
          }
        } else if (fetch) {
          console.log('  Photo: skipped (not available)');
        }

        return { success: true, action: 'updated', rondoClubId };
      }
    }

    // CREATE new person
    log('Creating new person');
    const response = await rondoClubRequest('wp/v2/people', 'POST', prepared.data, { verbose });
    const newId = response.body.id;
    updateSyncState(rondoClubDb, knvbId, sourceHash, newId);

    // Capture volunteer status from newly created person
    const createVolunteerStatus = toBooleanFlag(response.body.fields?.['huidig_vrijwilliger']) ? 1 : 0;
    updateVolunteerStatus(rondoClubDb, knvbId, createVolunteerStatus);

    // Log initial block status for newly created persons
    const newBlockStatus = prepared.data.fields?.['financiele_blokkade'] || false;
    if (newBlockStatus) {
      await logFinancialBlockActivity(newId, true, { verbose });
    }

    console.log(`Created person ${newId} (${prepared.data.fields.first_name} ${prepared.data.fields.last_name})`);

    // Sync functions/commissie work history for new person
    if (!skipFunctions) {
      const functionsResult = await syncFunctionsForMember(knvbId, newId, rondoClubDb, memberFunctions, memberCommittees, { verbose, force });
      if (functionsResult.synced) {
        console.log(`  Functions: ${functionsResult.added} added, ${functionsResult.ended} ended`);
      }
    }

    // Also sync linked parents so family relationships stay current.
    const parentResult = await syncParentsForMember(knvbId, rondoClubDb, { verbose, freshMemberData });
    if (parentResult.errors.length > 0) {
      console.log(`  Parent sync errors: ${parentResult.errors.length}`);
      parentResult.errors.forEach(e => console.log(`    - ${e.email || 'unknown'}: ${e.message}`));
    }

    const playerHistoryResult = freshTeamMemberships
      ? await syncSinglePlayerHistory({
        db: rondoClubDb,
        knvbId,
        rondoClubId: newId,
        teamRows: freshTeamMemberships,
        verbose
      })
      : await runPlayerHistorySync({ verbose, knvbIds: [knvbId] });
    if (playerHistoryResult.errors.length > 0) {
      console.log(`  Player history sync errors: ${playerHistoryResult.errors.length}`);
      playerHistoryResult.errors.forEach(e => console.log(`    - ${e.knvb_id || knvbId}: ${e.message}`));
    } else if (playerHistoryResult.created > 0 || playerHistoryResult.reconciled > 0) {
      console.log(`  Player history: ${playerHistoryResult.created || 0} added, ${playerHistoryResult.reconciled || 0} reconciled`);
    }

    // Photo upload (non-critical — failures logged but not propagated)
    if (fetch && fetchResult?.photoDownload?.success) {
      try {
        const photosDir = path.join(process.cwd(), 'photos');
        const photoFile = await findPhotoFile(knvbId, photosDir);
        if (photoFile.found) {
          await uploadPhotoToRondoClub(newId, photoFile.path, { verbose });
          updatePhotoState(rondoClubDb, knvbId, 'synced');
          console.log('  Photo: uploaded successfully');
        } else {
          console.log('  Photo: skipped (file not found after download)');
        }
      } catch (error) {
        console.log(`  Photo: upload failed: ${error.message}`);
      }
    } else if (fetch) {
      console.log('  Photo: skipped (not available)');
    }

    return { success: true, action: 'created', rondoClubId: newId };

  } finally {
    lapostaDb.close();
    rondoClubDb.close();
  }
}

/**
 * Look up a member by name (partial match)
 */
function findMemberByName(searchTerm) {
  const lapostaDb = openLapostaDb();
  try {
    const resultsJson = getLatestSportlinkResults(lapostaDb);
    if (!resultsJson) return [];

    const data = JSON.parse(resultsJson);
    const members = data.Members || data;
    const search = searchTerm.toLowerCase();

    return members.filter(m => {
      const fullName = `${m.FirstName} ${m.Infix || ''} ${m.LastName}`.toLowerCase();
      return fullName.includes(search);
    }).map(m => ({
      knvbId: m.PublicPersonId,
      name: `${m.FirstName} ${m.Infix ? m.Infix + ' ' : ''}${m.LastName}`,
      email: m.Email
    }));
  } finally {
    lapostaDb.close();
  }
}

module.exports = { syncIndividual, findMemberByName, mergeFreshMemberData, syncFunctionsForMember, syncParentsForMember };

// CLI
if (require.main === module) {
  const args = process.argv.slice(2);
  const verbose = args.includes('--verbose');
  const force = true;
  const dryRun = args.includes('--dry-run');
  const searchMode = args.includes('--search');
  const skipFunctions = args.includes('--skip-functions');
  const fetch = args.includes('--fetch');

  // Filter out flags to get the identifier
  const identifier = args.find(a => !a.startsWith('--'));

  if (!identifier) {
    console.log('Usage: node sync-individual.js <knvb-id> [options]');
    console.log('       node sync-individual.js --search <name> [options]');
    console.log('\nOptions:');
    console.log('  --verbose         Show detailed output');
    console.log('  --force           (legacy) no-op; sync is always forced');
    console.log('  --dry-run         Show what would be synced without making changes');
    console.log('  --search          Search for members by name');
    console.log('  --skip-functions  Skip syncing functions/commissie work history');
    console.log('  --fetch           Fetch fresh data from Sportlink (functions, VOG, etc.)');
    console.log('\nExamples:');
    console.log('  node sync-individual.js 12345678          # Sync by KNVB ID');
    console.log('  node sync-individual.js 12345678 --fetch  # Fetch fresh data from Sportlink first');
    console.log('  node sync-individual.js --search Jan      # Find members named Jan');
    process.exit(1);
  }

  if (searchMode) {
    const results = findMemberByName(identifier);
    if (results.length === 0) {
      console.log(`No members found matching "${identifier}"`);
    } else {
      console.log(`Found ${results.length} member(s):\n`);
      results.forEach(m => {
        console.log(`  ${m.knvbId}  ${m.name}  ${m.email || '(no email)'}`);
      });
    }
    process.exit(0);
  }

  syncIndividual(identifier, { verbose, force, dryRun, skipFunctions, fetch })
    .then(result => {
      if (!result.success) {
        process.exitCode = 1;
      }
    })
    .catch(err => {
      console.error('Error:', err.message);
      if (verbose) console.error(err.stack);
      process.exitCode = 1;
    });
}
