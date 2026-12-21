require('dotenv/config');

const { SPORTLINK_ORIGIN } = require('../lib/sportlink-urls');
const {
  openDb,
  getActiveTrackedMembers,
  upsertMemberFunctions,
  upsertMemberCommittees,
  upsertCommissies,
  clearMemberFunctions,
  clearMemberFunctionsForMember,
  clearMemberCommittees,
  clearMemberCommitteesForMember,
  upsertMemberFreeFields,
  clearMemberFreeFields,
  upsertMemberInvoiceData,
  clearMemberInvoiceData
} = require('../lib/rondo-club-db');
const { createSyncLogger } = require('../lib/logger');
const { SportlinkSession } = require('../lib/sportlink-session');
const { waitForSourceResponse, sourceResponses } = require('../lib/sportlink-source-retry');
const { loginToSportlink } = require('../lib/sportlink-login');
const { createLoggerAdapter, createDebugLogger } = require('../lib/log-adapters');
const { rondoClubRequest } = require('../lib/rondo-club-client');
const { parseMemberHeaderResponse } = require('../lib/photo-utils');
const { SportlinkApi } = require('../lib/sportlink-api');
const { SearchMembersClient } = require('../lib/sportlink-operations');

/** A Playwright page (browser path) vs a SportlinkApi / null (direct path). */
const isPlaywrightPage = (x) => x != null && typeof x.goto === 'function' && typeof x.waitForResponse === 'function';
const resolveApi = (x, logger) => (x instanceof SportlinkApi ? x : new SportlinkApi({ log: m => logger?.verbose?.(m) }));

/**
 * Parse functions API response
 * Expected structure (may vary - needs validation against real response):
 * {
 *   MemberFunctions: {
 *     Function: [{ FunctionDescription, RelationStart, RelationEnd, Status }]
 *   },
 *   MemberCommittees: {
 *     Committee: [{ CommitteeId, CommitteeName, CommitteeFunctionName, RelationStart, RelationEnd, Status }]
 *   }
 * }
 */
function parseFunctionsResponse(data, knvbId) {
  const functions = [];
  const committees = [];

  // Parse member functions
  const memberFunctions = data?.MemberFunctions?.Function || data?.Function || [];
  const funcArray = Array.isArray(memberFunctions) ? memberFunctions : [memberFunctions].filter(Boolean);

  for (const func of funcArray) {
    if (func.FunctionDescription) {
      functions.push({
        knvb_id: knvbId,
        function_description: func.FunctionDescription,
        relation_start: func.RelationStart || null,
        relation_end: func.RelationEnd || null,
        is_active: func.Status === 'ACTIVE' || func.Status === 'Actief' || !func.RelationEnd
      });
    }
  }

  // Parse member committees
  const memberCommittees = data?.MemberCommittees?.Committee || data?.Committee || [];
  const commArray = Array.isArray(memberCommittees) ? memberCommittees : [memberCommittees].filter(Boolean);

  for (const comm of commArray) {
    if (comm.CommitteeName) {
      committees.push({
        knvb_id: knvbId,
        committee_name: comm.CommitteeName,
        sportlink_committee_id: comm.PublicCommitteeId || comm.CommitteeId || null,
        role_name: comm.CommitteeFunctionName || comm.FunctionDescription || null,
        relation_start: comm.RelationStart || null,
        relation_end: comm.RelationEnd || null,
        is_active: comm.Status === 'ACTIVE' || comm.Status === 'Actief' || !comm.RelationEnd
      });
    }
  }

  return { functions, committees };
}

/**
 * Store successful Sportlink function and committee responses as authoritative snapshots.
 * Failed or missing endpoint responses are deliberately left untouched so a transient
 * Sportlink error cannot remove valid assignments.
 *
 * @param {Object} db - Database connection
 * @param {Object} snapshots - Snapshot data and completion state
 * @returns {{functionsCount: number, committeesCount: number}}
 */
function storeMemberFunctionSnapshots(db, snapshots) {
  const {
    recentOnly,
    processedMemberCount,
    functions,
    committees,
    successfulFunctionMembers,
    successfulCommitteeMembers
  } = snapshots;

  const replaceSnapshot = ({ rows, successfulMembers, clearAll, clearMember, upsert }) => {
    const hasCompleteFullSnapshot = !recentOnly && successfulMembers.size === processedMemberCount;

    if (hasCompleteFullSnapshot) {
      clearAll(db);
    } else {
      for (const knvbId of successfulMembers) {
        clearMember(db, knvbId);
      }
    }

    if (rows.length > 0) {
      upsert(db, rows);
    }
  };

  replaceSnapshot({
    rows: functions,
    successfulMembers: successfulFunctionMembers,
    clearAll: clearMemberFunctions,
    clearMember: clearMemberFunctionsForMember,
    upsert: upsertMemberFunctions
  });
  replaceSnapshot({
    rows: committees,
    successfulMembers: successfulCommitteeMembers,
    clearAll: clearMemberCommittees,
    clearMember: clearMemberCommitteesForMember,
    upsert: upsertMemberCommittees
  });

  return {
    functionsCount: functions.length,
    committeesCount: committees.length
  };
}

/**
 * Parse MemberFreeFields API response
 * Extracts Remarks1..Remarks8 plus legacy typed fields:
 * - Remarks3 -> freescout_id
 * - Remarks8 -> vog_datum
 * @param {Object} data - MemberFreeFields API response
 * @param {string} knvbId - Member KNVB ID
 * @returns {{freescout_id: number|null, vog_datum: string|null, remark1: string|null, remark2: string|null, remark3: string|null, remark4: string|null, remark5: string|null, remark6: string|null, remark7: string|null, remark8: string|null}}
 */
function parseFreeFieldsResponse(data, knvbId) {
  const freeFields = data?.FreeFields || {};

  const getRemarkValue = (key) => {
    const value = freeFields?.[key]?.Value;
    if (value === null || value === undefined) return null;
    const trimmed = String(value).trim();
    return trimmed || null;
  };

  const remarkValues = {
    remark1: getRemarkValue('Remarks1'),
    remark2: getRemarkValue('Remarks2'),
    remark3: getRemarkValue('Remarks3'),
    remark4: getRemarkValue('Remarks4'),
    remark5: getRemarkValue('Remarks5'),
    remark6: getRemarkValue('Remarks6'),
    remark7: getRemarkValue('Remarks7'),
    remark8: getRemarkValue('Remarks8')
  };

  // Remarks3 = FreeScout ID (number)
  const remarks3 = remarkValues.remark3;
  const freescoutId = remarks3 ? parseInt(remarks3, 10) : null;

  // Remarks8 = VOG datum (date string, format may vary)
  const remarks8 = remarkValues.remark8;
  // Normalize date to YYYY-MM-DD if present
  let vogDatum = null;
  if (remarks8) {
    // Try to parse date - Sportlink may use various formats
    // Common formats: YYYY-MM-DD, DD-MM-YYYY
    if (/^\d{4}-\d{2}-\d{2}$/.test(remarks8)) {
      vogDatum = remarks8;
    } else if (/^\d{2}-\d{2}-\d{4}$/.test(remarks8)) {
      // Convert DD-MM-YYYY to YYYY-MM-DD
      const [day, month, year] = remarks8.split('-');
      vogDatum = `${year}-${month}-${day}`;
    } else {
      // Store as-is if unknown format
      vogDatum = remarks8;
    }
  }

  return {
    knvb_id: knvbId,
    freescout_id: isNaN(freescoutId) ? null : freescoutId,
    vog_datum: vogDatum,
    ...remarkValues
  };
}

/**
 * Fetch member data from the /other tab (both FreeFields and MemberHeader APIs)
 * @param {Object} page - Playwright page object
 * @param {string} knvbId - Member KNVB ID
 * @param {Object} logger - Logger instance
 * @returns {Promise<{knvb_id: string, freescout_id: number|null, vog_datum: string|null, has_financial_block: number, photo_url: string|null, photo_date: string|null}|null>}
 */
async function fetchMemberDataFromOtherPage(page, knvbId, logger, { strict = false } = {}) {
  // Direct path (no browser): the endpoints the /other tab fires.
  if (!isPlaywrightPage(page)) {
    const api = resolveApi(page, logger);
    try {
      return await fetchMemberDataFromOtherPageDirect(api, knvbId, logger);
    } catch (err) {
      if (strict) throw err;
      logger?.verbose?.(`  No other-page data captured (direct: ${err.message})`);
      return null;
    }
  }

  const otherUrl = `${SPORTLINK_ORIGIN}/member/member-details/${knvbId}/other`;

  // Set up promises BEFORE navigation (existing pattern)
  const freeFieldsPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/remarks/MemberFreeFields?')
  );

  // Read the header in parallel, including the SPA's token-refresh retry.
  const memberHeaderPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/member/MemberHeader?')
  );

  logger.verbose(`  Navigating to ${otherUrl}...`);
  await page.goto(otherUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

  // Await both responses
  const responses = await Promise.all([
    freeFieldsPromise,
    memberHeaderPromise
  ]);
  const [freeFieldsResponse, memberHeaderResponse] = sourceResponses(responses, strict);

  // Parse FreeFields response
  let freeFieldsData = null;
  if (freeFieldsResponse && freeFieldsResponse.ok()) {
    try {
      freeFieldsData = await freeFieldsResponse.json();
    } catch (err) {
      logger.verbose(`  Error parsing MemberFreeFields: ${err.message}`);
    }
  }

  // Parse MemberHeader response
  let memberHeaderData = null;
  if (memberHeaderResponse && memberHeaderResponse.ok()) {
    try {
      memberHeaderData = await memberHeaderResponse.json();
    } catch (err) {
      logger.verbose(`  Error parsing MemberHeader: ${err.message}`);
    }
  }

  if (strict && (!freeFieldsData?.FreeFields || !Object.hasOwn(freeFieldsData.FreeFields.Remarks8 || {}, 'Value') || !memberHeaderData)) {
    throw Object.assign(new Error('Incomplete MemberFreeFields/MemberHeader response; VOG coverage not confirmed'), {
      code: 'ERR_SPORTLINK_SOURCE_INCOMPLETE'
    });
  }

  // Merge both data sources
  if (!freeFieldsData && !memberHeaderData) {
    logger.verbose(`  No API responses captured`);
    return null;
  }

  const freeFieldsResult = freeFieldsData ? parseFreeFieldsResponse(freeFieldsData, knvbId) : {
    knvb_id: knvbId,
    freescout_id: null,
    vog_datum: null,
    remark1: null,
    remark2: null,
    remark3: null,
    remark4: null,
    remark5: null,
    remark6: null,
    remark7: null,
    remark8: null
  };
  const memberHeaderResult = memberHeaderData ? parseMemberHeaderResponse(memberHeaderData, knvbId) : { has_financial_block: 0, photo_url: null, photo_date: null };

  logger.verbose(`  Financial block: ${memberHeaderResult.has_financial_block}, Photo: ${memberHeaderResult.photo_url ? 'yes' : 'no'}`);

  return {
    knvb_id: knvbId,
    freescout_id: freeFieldsResult.freescout_id,
    vog_datum: freeFieldsResult.vog_datum,
    remark1: freeFieldsResult.remark1,
    remark2: freeFieldsResult.remark2,
    remark3: freeFieldsResult.remark3,
    remark4: freeFieldsResult.remark4,
    remark5: freeFieldsResult.remark5,
    remark6: freeFieldsResult.remark6,
    remark7: freeFieldsResult.remark7,
    remark8: freeFieldsResult.remark8,
    has_financial_block: memberHeaderResult.has_financial_block,
    photo_url: memberHeaderResult.photo_url,
    photo_date: memberHeaderResult.photo_date
  };
}

/**
 * Parse MemberPaymentInvoiceAddress API response
 * @param {Object} data - API response
 * @returns {Object} - Parsed address fields
 */
function parseInvoiceAddressResponse(data) {
  const address = data?.Address || {};
  return {
    invoice_street: address.StreetName || null,
    invoice_house_number: address.AddressNumber ? String(address.AddressNumber) : null,
    invoice_house_number_addition: address.AddressNumberAppendix || null,
    invoice_postal_code: address.ZipCode || null,
    invoice_city: address.City || null,
    invoice_country: address.CountryName || null,
    invoice_address_is_default: address.IsDefault === true ? 1 : 0
  };
}

/**
 * Parse MemberPaymentInvoiceInformation API response
 * @param {Object} data - API response
 * @returns {Object} - Parsed invoice contact fields
 */
function parseInvoiceInfoResponse(data) {
  const info = data?.PaymentInvoiceInformation || {};
  return {
    invoice_last_name: info.LastName || null,
    invoice_infix: info.Infix || null,
    invoice_initials: info.Initials || null,
    invoice_email: info.EmailAddress || null,
    invoice_external_code: info.ExternalInvoiceCode || null
  };
}

/**
 * Fetch member financial/invoice data from the /financial tab
 * Captures MemberPaymentInvoiceAddress and MemberPaymentInvoiceInformation API responses
 * @param {Object} page - Playwright page object
 * @param {string} knvbId - Member KNVB ID
 * @param {Object} logger - Logger instance
 * @returns {Promise<Object|null>} - Combined invoice data or null
 */
async function fetchMemberFinancialData(page, knvbId, logger) {
  // Direct path (no browser): the endpoints the /financial tab fires.
  if (!isPlaywrightPage(page)) {
    const api = resolveApi(page, logger);
    try {
      return await fetchMemberFinancialDataDirect(api, knvbId, logger);
    } catch (err) {
      logger?.verbose?.(`  No financial API responses captured (direct: ${err.message})`);
      return null;
    }
  }

  const financialUrl = `${SPORTLINK_ORIGIN}/member/member-details/${knvbId}/financial`;

  // Set up promises BEFORE navigation to capture API responses
  const invoiceAddressPromise = page.waitForResponse(
    resp => resp.url().includes('/MemberPaymentInvoiceAddress'),
    { timeout: 15000 }
  ).catch(() => null);

  const invoiceInfoPromise = page.waitForResponse(
    resp => resp.url().includes('/MemberPaymentInvoiceInformation'),
    { timeout: 15000 }
  ).catch(() => null);

  logger.verbose(`  Navigating to ${financialUrl}...`);
  await page.goto(financialUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

  // Await both responses
  const [addressResponse, infoResponse] = await Promise.all([
    invoiceAddressPromise,
    invoiceInfoPromise
  ]);

  // Parse invoice address response
  let addressData = null;
  if (addressResponse && addressResponse.ok()) {
    try {
      addressData = await addressResponse.json();
    } catch (err) {
      logger.verbose(`  Error parsing MemberPaymentInvoiceAddress: ${err.message}`);
    }
  }

  // Parse invoice info response
  let infoData = null;
  if (infoResponse && infoResponse.ok()) {
    try {
      infoData = await infoResponse.json();
    } catch (err) {
      logger.verbose(`  Error parsing MemberPaymentInvoiceInformation: ${err.message}`);
    }
  }

  // If no data captured, return null
  if (!addressData && !infoData) {
    logger.verbose(`  No financial API responses captured`);
    return null;
  }

  // Combine parsed data
  const addressParsed = addressData ? parseInvoiceAddressResponse(addressData) : {};
  const infoParsed = infoData ? parseInvoiceInfoResponse(infoData) : {};

  const result = {
    knvb_id: knvbId,
    ...addressParsed,
    ...infoParsed
  };

  // Log what we found
  const hasCustomAddress = result.invoice_address_is_default === 0;
  const hasEmail = !!result.invoice_email;
  const hasExternalCode = !!result.invoice_external_code;

  if (hasCustomAddress || hasEmail || hasExternalCode) {
    logger.verbose(`  Invoice data: custom address=${hasCustomAddress}, email=${hasEmail}, external code=${hasExternalCode}`);
  }

  return result;
}

/**
 * Fetch member general data (person, communication, address, parental info) from /general tab
 * @param {Object} page - Playwright page object
 * @param {string} knvbId - Member KNVB ID
 * @param {Object} logger - Logger instance
 * @returns {Promise<Object|null>} - Flat member object in SearchMembers-style format, or null
 */
/** Shared validation + mapping for the /general endpoints (browser and direct paths). */
function buildGeneralMember(knvbId, { personData, communicationData, addressesData, parentalInfoData }, { strict = false, logger } = {}) {
  if (!personData && !communicationData && !addressesData && !parentalInfoData) {
    logger?.verbose?.(`  No general API responses captured`);
    return null;
  }

  if (strict && (personData?.Person?.PublicPersonId !== knvbId
    || !['FirstName', 'LastName', 'DateOfBirth'].every(key => Object.hasOwn(personData.Person, key))
    || !['Email1', 'Email2'].every(key => Object.hasOwn(communicationData?.Communication || {}, key))
    || !Object.hasOwn(addressesData || {}, 'Address')
    || !['EmailAddressParent1', 'EmailAddressParent2'].every(key => Object.hasOwn(parentalInfoData || {}, key)))) {
    throw new Error('Incomplete general/parent response; person and parent coverage not confirmed');
  }

  // Map to flat SearchMembers-style object
  const person = personData?.Person || {};
  const comm = communicationData?.Communication || {};
  const addr = Array.isArray(addressesData?.Address) ? addressesData.Address[0] || {} : addressesData?.Address || {};
  const parent = parentalInfoData || {};

  return {
    PublicPersonId: person.PublicPersonId || knvbId,
    FirstName: person.FirstName || null,
    Infix: person.Infix || null,
    LastName: person.LastName || null,
    GenderCode: person.GenderCode || null,
    DateOfBirth: person.DateOfBirth || null,
    MemberSince: person.MemberSince || null,
    DateOfPassing: person.DateOfPassing || null,
    TypeOfMemberDescription: person.TypeOfMemberDescription || null,
    Email: comm.Email1 || null,
    Email2: comm.Email2 || null,
    Mobile: comm.Mobile1 || null,
    Mobile2: comm.Mobile2 || null,
    Telephone: comm.Telephone1 || null,
    Telephone2: comm.Telephone2 || null,
    StreetName: addr.StreetName || null,
    AddressNumber: addr.AddressNumber || null,
    AddressNumberAppendix: addr.AddressNumberAppendix || null,
    ZipCode: addr.ZipCode || null,
    City: addr.City || null,
    CountryCode: addr.CountryCode || null,
    CountryName: addr.CountryName || null,
    NameParent1: parent.NameParent1 || null,
    TelephoneParent1: parent.TelephoneParent1 || null,
    EmailAddressParent1: parent.EmailAddressParent1 || null,
    NameParent2: parent.NameParent2 || null,
    TelephoneParent2: parent.TelephoneParent2 || null,
    EmailAddressParent2: parent.EmailAddressParent2 || null
  };
}

async function fetchMemberGeneralData(page, knvbId, logger, { strict = false } = {}) {
  // Direct path (no browser): same endpoints the /general tab fires.
  if (!isPlaywrightPage(page)) {
    const api = resolveApi(page, logger);
    const calls = [
      ['personData', () => api.call('member/persondata/MemberPersonData', { params: { PublicPersonId: knvbId } })],
      ['communicationData', () => api.call('member/persondata/MemberCommunication', { params: { PublicPersonId: knvbId } })],
      ['addressesData', () => api.call('member/persondata/MemberAddresses', { params: { PublicPersonId: knvbId } })],
      ['parentalInfoData', () => api.call('member/MemberParentalInfo', { params: { PublicPersonId: knvbId } })],
    ];
    const settled = await Promise.allSettled(calls.map(([, fn]) => fn()));
    if (strict) {
      const failed = settled.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
    }
    const data = {};
    calls.forEach(([key], i) => { data[key] = settled[i].status === 'fulfilled' ? settled[i].value : null; });
    return buildGeneralMember(knvbId, data, { strict, logger });
  }

  const generalUrl = `${SPORTLINK_ORIGIN}/member/member-details/${knvbId}/general`;

  // Set up promises BEFORE navigation to capture API responses
  const personDataPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/member/persondata/MemberPersonData?')
  );

  const communicationPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/member/persondata/MemberCommunication?')
  );

  const addressesPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/member/persondata/MemberAddresses?')
  );

  const parentalInfoPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/member/MemberParentalInfo?')
  );

  logger.verbose(`  Navigating to ${generalUrl}...`);
  await page.goto(generalUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

  const [personDataResponse, communicationResponse, addressesResponse, parentalInfoResponse] = sourceResponses(await Promise.all([
    personDataPromise,
    communicationPromise,
    addressesPromise,
    parentalInfoPromise
  ]), strict);

  // Parse responses
  let personData = null;
  if (personDataResponse && personDataResponse.ok()) {
    try { personData = await personDataResponse.json(); } catch (err) {
      logger.verbose(`  Error parsing MemberPersonData: ${err.message}`);
    }
  }

  let communicationData = null;
  if (communicationResponse && communicationResponse.ok()) {
    try { communicationData = await communicationResponse.json(); } catch (err) {
      logger.verbose(`  Error parsing MemberCommunication: ${err.message}`);
    }
  }

  let addressesData = null;
  if (addressesResponse && addressesResponse.ok()) {
    try { addressesData = await addressesResponse.json(); } catch (err) {
      logger.verbose(`  Error parsing MemberAddresses: ${err.message}`);
    }
  }

  let parentalInfoData = null;
  if (parentalInfoResponse && parentalInfoResponse.ok()) {
    try { parentalInfoData = await parentalInfoResponse.json(); } catch (err) {
      logger.verbose(`  Error parsing MemberParentalInfo: ${err.message}`);
    }
  }

  if (!personData && !communicationData && !addressesData && !parentalInfoData) {
    logger.verbose(`  No general API responses captured`);
    return null;
  }

  return buildGeneralMember(knvbId, { personData, communicationData, addressesData, parentalInfoData }, { strict, logger });
}

/**
 * Fetch functions for a single member
 * Captures both MemberFunctions and MemberCommittees API responses
 */
async function fetchMemberFunctions(page, knvbId, logger, { strict = false } = {}) {
  // Direct path (no browser): the two endpoints the /functions tab fires.
  if (!isPlaywrightPage(page)) {
    const api = resolveApi(page, logger);
    try {
      return await fetchMemberFunctionsDirect(api, knvbId, logger);
    } catch (err) {
      if (strict) throw err;
      logger?.verbose?.(`  No functions/committees captured (direct: ${err.message})`);
      return null;
    }
  }

  const functionsUrl = `${SPORTLINK_ORIGIN}/member/member-details/${knvbId}/functions`;

  // Set up promises to wait for both responses
  // Use precise URL matching to avoid capturing UnionMemberFunctions instead of MemberFunctions
  const functionsPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/function/MemberFunctions?')
  );

  const committeesPromise = waitForSourceResponse(page,
    resp => resp.url().includes('/function/MemberCommittees?')
  );

  logger.verbose(`  Navigating to ${functionsUrl}...`);
  await page.goto(functionsUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

  // Wait for both responses (or timeout)
  const [functionsResponse, committeesResponse] = sourceResponses(await Promise.all([
    functionsPromise,
    committeesPromise
  ]), strict);

  // Parse the responses
  let functionsData = null;
  let committeesData = null;

  if (functionsResponse && functionsResponse.ok()) {
    try {
      functionsData = await functionsResponse.json();
    } catch (err) {
      logger.verbose(`  Error parsing MemberFunctions: ${err.message}`);
    }
  }

  if (committeesResponse && committeesResponse.ok()) {
    try {
      committeesData = await committeesResponse.json();
    } catch (err) {
      logger.verbose(`  Error parsing MemberCommittees: ${err.message}`);
    }
  }

  if (strict && (!Array.isArray(functionsData?.Function) || !Array.isArray(committeesData?.Committee)
    || functionsData.Function.some(row => !row?.FunctionDescription)
    || committeesData.Committee.some(row => !row?.CommitteeName || !row?.CommitteeFunctionName))) {
    throw new Error('Incomplete functions/committees response; empty results must be explicit arrays');
  }

  // Combine the responses
  if (functionsData || committeesData) {
    return {
      MemberFunctions: functionsData,
      MemberCommittees: committeesData,
      snapshot_complete: {
        functions: functionsData !== null,
        committees: committeesData !== null
      }
    };
  }

  logger.verbose(`  No API responses captured`);
  return null;
}

/**
 * Fetch team memberships for a single member from /memberships tab.
 * Ensures inactive memberships are included by toggling all showInactive checkboxes
 * and explicitly requesting MemberTeams with ShowInactive=true.
 * @param {Object} page - Playwright page object
 * @param {string} knvbId - Member KNVB ID
 * @param {Object} logger - Logger instance
 * @returns {Promise<Array>} Array of Team entries
 */
/**
 * Fetch team memberships for a single member (ShowInactive=true).
 * Uses the direct API by default; pass a Playwright `page` to keep the browser path.
 */
async function fetchMemberTeamMemberships(pageOrApi, knvbId, logger, { strict = false, retryPanel = true, direct } = {}) {
  const isPage = pageOrApi && typeof pageOrApi.goto === 'function';
  if (direct !== false && !isPage) {
    const api = pageOrApi instanceof SportlinkApi ? pageOrApi : new SportlinkApi({ log: logger?.verbose?.bind(logger?.verbose) });
    const data = await api.call('member/team/MemberTeams', { params: { PublicPersonId: knvbId, ShowInactive: true } });
    if (strict && !Array.isArray(data?.Team)) throw new Error('MemberTeams response has no explicit Team array');
    const teams = Array.isArray(data?.Team) ? data.Team : [];
    logger?.verbose?.(`  Found ${teams.length} team membership row(s)`);
    return teams;
  }
  const page = pageOrApi;
  const membershipsUrl = `${SPORTLINK_ORIGIN}/member/member-details/${knvbId}/memberships`;

  // The showInactive toggle is rendered asynchronously by the SPA after the
  // load event fires. The panel occasionally misses its first render after a
  // sequence of member-detail navigations, so reload it once before failing.
  let panelLoaded = false;
  for (let attempt = 1; attempt <= (retryPanel ? 2 : 1); attempt++) {
    logger.verbose(`  Navigating to ${membershipsUrl}...`);
    await page.goto(membershipsUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    // Sportlink pages often keep background requests open; avoid strict networkidle waits.
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    try {
      await page.waitForSelector('input[name="showInactive"]', { timeout: 10000 });
      panelLoaded = true;
      break;
    } catch {
      if (await page.getByText('Er is geen persoon gevonden met deze relatiecode', { exact: true }).isVisible()) {
        const error = new Error(`Sportlink has no person for relation code ${knvbId}; membership history was not read`);
        error.code = 'ERR_SPORTLINK_MEMBER_NOT_FOUND';
        throw error;
      }
      if (retryPanel && attempt === 1) logger.verbose('  MemberTeams panel did not render; retrying once...');
    }
  }

  if (!panelLoaded) {
    if (strict) {
      const error = new Error('MemberTeams panel not loaded; absence does not prove an empty membership list');
      error.code = 'ERR_MEMBER_TEAMS_PANEL_NOT_LOADED';
      throw error;
    }
    logger.verbose(`  No showInactive toggle present — treating as no memberships`);
    return [];
  }
  const inactiveToggles = await page.$$('input[name="showInactive"]');

  // Direct requests to /navajo/entity/.../MemberTeams return 401 because they
  // miss the SPA's auth header. Instead, set up a response intercept and let
  // the SPA fire the request itself when we toggle showInactive — its native
  // call carries the right credentials.
  const responsePromise = waitForSourceResponse(page,
    resp =>
      resp.url().includes('/navajo/entity/common/clubweb/member/team/MemberTeams') &&
      resp.url().includes('ShowInactive=true') &&
      resp.request().method() === 'GET',
    30000
  );

  for (const toggle of inactiveToggles) {
    try {
      if (!(await toggle.isChecked())) {
        await toggle.click({ force: true });
      }
    } catch (err) {
      logger.verbose(`  Could not toggle showInactive checkbox: ${err.message}`);
    }
  }

  const { response, error } = await responsePromise;
  if (error) throw error;

  if (!response.ok()) {
    throw new Error(`MemberTeams request failed (${response.status()} ${response.statusText()})`);
  }

  const contentType = (response.headers()['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error(`MemberTeams returned non-JSON content-type (${contentType || 'unknown'})`);
  }

  let parsed;
  try {
    parsed = await response.json();
  } catch (err) {
    throw new Error(`MemberTeams JSON parse error: ${err.message}`);
  }

  if (strict && !Array.isArray(parsed?.Team)) throw new Error('MemberTeams response has no explicit Team array');
  const teams = Array.isArray(parsed?.Team) ? parsed.Team : [];
  logger.verbose(`  Found ${teams.length} team membership row(s)`);
  return teams;
}

/**
 * Fetch KNVB IDs of volunteers needing VOG from Rondo Club API.
 * These are people we're actively waiting on a change for, so we want to
 * check their Sportlink data daily regardless of LastUpdate.
 * @param {Object} logger - Logger instance
 * @returns {Promise<Set<string>>} Set of KNVB IDs
 */
async function fetchVogFilteredKnvbIds(logger) {
  const knvbIds = new Set();
  let page = 1;

  try {
    while (true) {
      const response = await rondoClubRequest(
        `rondo/v1/people/filtered?huidig_vrijwilliger=1&vog_missing=1&vog_older_than_years=3&per_page=100&page=${page}`,
        'GET',
        null,
        { logger }
      );

      const data = response.body;
      if (!data.people || data.people.length === 0) break;

      for (const person of data.people) {
        const knvbId = person.fields?.['knvb_id'];
        if (knvbId) knvbIds.add(String(knvbId));
      }

      if (page >= (data.total_pages || 1)) break;
      page++;
    }
  } catch (err) {
    logger.verbose(`Could not fetch VOG-filtered people from Rondo Club: ${err.message}`);
  }

  return knvbIds;
}

/**
 * Filter members to only those updated recently (by LastUpdate or PersonImageDate)
 * @param {Array} members - Array of tracked members [{knvb_id, rondo_club_id}]
 * @param {Map} memberDataMap - Map of knvb_id -> member data (includes LastUpdate, PersonImageDate)
 * @returns {Array} Filtered members
 */
function filterRecentlyUpdated(members, memberDataMap, days = 2) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  return members.filter(member => {
    const memberData = memberDataMap.get(member.knvb_id);
    if (!memberData || !memberData.LastUpdate) {
      // If no LastUpdate data, include the member (safe fallback)
      return true;
    }

    // Parse LastUpdate field (format: "YYYY-MM-DD" or similar)
    const lastUpdate = new Date(memberData.LastUpdate);
    if (lastUpdate >= cutoff) return true;

    // Also include members with recent PersonImageDate (photo changed)
    if (memberData.PersonImageDate) {
      const imageDate = new Date(memberData.PersonImageDate);
      if (imageDate >= cutoff) return true;
    }

    return false;
  });
}

/**
 * Select the quarter of tracked members assigned to the current Amsterdam
 * schedule slot. The four daily functions runs therefore cover every active
 * member once per day, even when Sportlink does not update LastUpdate after a
 * function or committee assignment changes.
 *
 * @param {Array<{knvb_id: string}>} members - All active tracked members
 * @param {Date} [now] - Current time (injectable for tests)
 * @returns {Array<{knvb_id: string}>} Members for this run's coverage slot
 */
function selectDailyCoverageMembers(members, now = new Date()) {
  const hour = Number.parseInt(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Amsterdam',
    hour: '2-digit',
    hour12: false
  }).format(now), 10);

  let slot = 3;
  if (hour < 9) slot = 0;
  else if (hour < 12) slot = 1;
  else if (hour < 15) slot = 2;

  return [...members]
    .sort((a, b) => String(a.knvb_id).localeCompare(String(b.knvb_id)))
    .filter((member, index) => index % 4 === slot);
}

/**
 * Main download orchestration
 * @param {Object} options
 * @param {Object} [options.logger] - Logger instance
 * @param {boolean} [options.verbose=false] - Verbose mode
 * @param {boolean} [options.withInvoice=false] - Also fetch invoice data from /financial tab (slow, run monthly)
 * @param {boolean} [options.recentOnly=true] - Only process members with recent updates
 * @param {number} [options.days=2] - Number of days back to consider for recent updates
 * @param {Object} [options.page] - Shared Playwright page (already logged in). If provided, skips browser launch and login.
 * @returns {Promise<{success: boolean, total: number, downloaded: number, functionsCount: number, committeesCount: number, errors: Array}>}
 */
/**
 * Direct-API equivalents of the per-member fetchers (no browser).
 * Return the same shapes the parsers consume.
 */
async function fetchMemberFunctionsDirect(api, knvbId, logger) {
  const [functionsData, committeesData] = await api.callAll([
    { endpoint: 'member/function/MemberFunctions', opts: { params: { PublicPersonId: knvbId } } },
    { endpoint: 'member/function/MemberCommittees', opts: { params: { PublicPersonId: knvbId } } },
  ]);
  if (!Array.isArray(functionsData?.Function) || !Array.isArray(committeesData?.Committee)) {
    throw new Error('Incomplete functions/committees response; empty results must be explicit arrays');
  }
  return {
    MemberFunctions: functionsData,
    MemberCommittees: committeesData,
    snapshot_complete: { functions: true, committees: true },
  };
}

async function fetchMemberDataFromOtherPageDirect(api, knvbId, logger) {
  const [freeFieldsData, memberHeaderData] = await api.callAll([
    { endpoint: 'member/remarks/MemberFreeFields', opts: { params: { PublicPersonId: knvbId } } },
    { endpoint: 'member/MemberHeader', opts: { params: { PublicPersonId: knvbId } } },
  ]);
  if (!freeFieldsData?.FreeFields || !Object.hasOwn(freeFieldsData.FreeFields.Remarks8 || {}, 'Value')) {
    throw new Error('Incomplete MemberFreeFields/MemberHeader response; VOG coverage not confirmed');
  }
  const freeFieldsResult = freeFieldsData ? parseFreeFieldsResponse(freeFieldsData, knvbId) : null;
  const memberHeaderResult = memberHeaderData ? parseMemberHeaderResponse(memberHeaderData, knvbId) : null;
  if (!freeFieldsResult && !memberHeaderResult) return null;
  return {
    knvb_id: knvbId,
    freescout_id: freeFieldsResult?.freescout_id ?? null,
    vog_datum: freeFieldsResult?.vog_datum ?? null,
    remark1: freeFieldsResult?.remark1 ?? null,
    remark2: freeFieldsResult?.remark2 ?? null,
    remark3: freeFieldsResult?.remark3 ?? null,
    remark4: freeFieldsResult?.remark4 ?? null,
    remark5: freeFieldsResult?.remark5 ?? null,
    remark6: freeFieldsResult?.remark6 ?? null,
    remark7: freeFieldsResult?.remark7 ?? null,
    remark8: freeFieldsResult?.remark8 ?? null,
    has_financial_block: memberHeaderResult?.has_financial_block ?? 0,
    photo_url: memberHeaderResult?.photo_url ?? null,
    photo_date: memberHeaderResult?.photo_date ?? null,
  };
}

async function fetchMemberFinancialDataDirect(api, knvbId, logger) {
  const [addressData, infoData] = await api.callAll([
    { endpoint: 'member/financial/MemberPaymentInvoiceAddress', opts: { params: { PublicPersonId: knvbId } } },
    { endpoint: 'member/financial/MemberPaymentInvoiceInformation', opts: { params: { PublicPersonId: knvbId } } },
  ]);
  if (!addressData && !infoData) return null;
  const result = {
    knvb_id: knvbId,
    ...(addressData ? parseInvoiceAddressResponse(addressData) : {}),
    ...(infoData ? parseInvoiceInfoResponse(infoData) : {}),
  };
  return result;
}

// A member can disappear between the People import and a Functions run.
// Share one fresh active roster across workers, and fail closed on a bad lookup.
async function fetchActiveMemberIds(api, logger) {
  try {
    const members = await new SearchMembersClient(api).search();
    const ids = new Set(members.map(member => member?.PublicPersonId));
    if (!ids.size || ids.size !== members.length
        || members.some(m => typeof m?.PublicPersonId !== 'string' || !m.PublicPersonId.trim())) {
      throw new Error('Incomplete or ambiguous active member list');
    }
    return ids;
  } catch (error) {
    logger.log(`Could not verify rejected Sportlink IDs: ${error.message}`);
    return null;
  }
}

async function runFunctionsDownload(options = {}) {
  const { logger: providedLogger, verbose = false, withInvoice = false, recentOnly = true, days = 2, page: sharedPage, onProgress = null } = options;
  const logger = providedLogger || createSyncLogger({ verbose });

  const result = {
    success: true,
    total: 0,
    downloaded: 0,
    functionsCount: 0,
    committeesCount: 0,
    freeFieldsCount: 0,
    invoiceDataCount: 0,
    awaitingPeople: 0,
    skipped: 0,
    errors: []
  };

  const db = options.db || openDb();
  try {
    // Get all tracked members (those already synced to Rondo Club)
    let members = getActiveTrackedMembers(db);
    const allMembersCount = members.length;

    if (members.length === 0) {
      logger.log('No tracked members found. Run Rondo Club sync first.');
      return result;
    }

    // Filter members by LastUpdate if recentOnly is true
    if (recentOnly) {
      const { openDb: openLapostaDb, getLatestSportlinkResults } = require('../lib/laposta-db');
      const lapostaDb = openLapostaDb();
      let resultsJson;
      try {
        resultsJson = getLatestSportlinkResults(lapostaDb);
      } finally {
        lapostaDb.close();
      }

      if (resultsJson) {
        try {
          const resultsData = JSON.parse(resultsJson);
          const membersArray = resultsData.Members || [];

          // Build map of PublicPersonId -> member data (includes LastUpdate)
          const memberDataMap = new Map();
          membersArray.forEach(m => {
            if (m.PublicPersonId) {
              memberDataMap.set(String(m.PublicPersonId), m);
            }
          });

          const recentMembers = filterRecentlyUpdated(members, memberDataMap, days);
          const recentKnvbIds = new Set(recentMembers.map(m => m.knvb_id));

          // Also fetch VOG-filtered people from Rondo Club (volunteers we're waiting on)
          const vogKnvbIds = await fetchVogFilteredKnvbIds(logger);
          let vogAddedCount = 0;
          if (vogKnvbIds.size > 0) {
            // Add VOG members not already in the recent set
            for (const member of members) {
              if (!recentKnvbIds.has(member.knvb_id) && vogKnvbIds.has(member.knvb_id)) {
                recentMembers.push(member);
                recentKnvbIds.add(member.knvb_id);
                vogAddedCount++;
              }
            }
          }

          // Sportlink's member LastUpdate does not reliably change when a
          // function or committee assignment changes. Add one deterministic
          // quarter of all members per scheduled run so everyone is checked
          // once each day without turning every run into a full sync.
          const coverageMembers = selectDailyCoverageMembers(members);
          let coverageAddedCount = 0;
          for (const member of coverageMembers) {
            if (!recentKnvbIds.has(member.knvb_id)) {
              recentMembers.push(member);
              recentKnvbIds.add(member.knvb_id);
              coverageAddedCount++;
            }
          }

          members = recentMembers;
          const recentCount = members.length - vogAddedCount - coverageAddedCount;
          logger.log(`Processing ${members.length} of ${allMembersCount} members (${recentCount} recent + ${vogAddedCount} VOG-filtered + ${coverageAddedCount} daily coverage)`);
        } catch (err) {
          logger.verbose(`Error filtering members, processing all: ${err.message}`);
          logger.log(`Processing ${members.length} members (full sync)`);
        }
      } else {
        logger.verbose('No cached Sportlink results found, processing all members');
        logger.log(`Processing ${members.length} members (full sync)`);
      }
    } else {
      logger.log(`Processing ${members.length} members (full sync)`);
    }

    result.total = members.length;

    // NOTE: We no longer clear tables here at the start.
    // Tables are cleared atomically with upserts at the END of the download,
    // preventing race conditions where other syncs see empty tables mid-process.

    const logDebug = createDebugLogger();
    let session;
    let page;
    let directApi = null;

    if (sharedPage) {
      page = sharedPage;
    } else if (options.direct !== false) {
      try {
        directApi = options.api || new SportlinkApi({ log: m => logger.verbose(m) });
        // Warm up auth once so failures surface before processing members.
        await directApi.call('user/ClubAuthorizations');
      } catch (err) {
        if (options.direct === true) throw err;
        logger.log(`Direct API unavailable (${err.message}); falling back to browser path`);
        directApi = null;
      }
    }

    if (!directApi && !sharedPage) {
      session = new SportlinkSession({ logger });
      page = await session.getPage();
      page.on('request', r => logDebug('>>', r.method(), r.url()));
      page.on('response', r => logDebug('<<', r.status(), r.url()));
    }

    // Per-member fetchers: direct API when available, browser capture otherwise.
    const fetchFn = {
      functions: id => directApi ? fetchMemberFunctionsDirect(directApi, id, logger) : fetchMemberFunctions(page, id, logger),
      other: id => directApi ? fetchMemberDataFromOtherPageDirect(directApi, id, logger) : fetchMemberDataFromOtherPage(page, id, logger),
      financial: id => directApi ? fetchMemberFinancialDataDirect(directApi, id, logger) : fetchMemberFinancialData(page, id, logger),
    };

    let memberProcessed = 0;
    const allFunctions = [];
    const allCommittees = [];
    const allFreeFields = [];
    const allInvoiceData = [];
    const uniqueCommitteeNames = new Set();
    const successfulFunctionMembers = new Set();
    const successfulCommitteeMembers = new Set();
    const incompleteMembers = [];
    let activeIdsPromise;

    const processMember = async (member) => {
      memberProcessed++;
      logger.verbose(`Processing ${memberProcessed}/${members.length}: ${member.knvb_id}`);
      if (onProgress) {
        onProgress({ current: memberProcessed, total: members.length, label: member.knvb_id });
      }

      try {
        const data = await fetchFn.functions(member.knvb_id);

        if (data) {
          const parsed = parseFunctionsResponse(data, member.knvb_id);

          if (data.snapshot_complete?.functions) {
            successfulFunctionMembers.add(member.knvb_id);
          }
          if (data.snapshot_complete?.committees) {
            successfulCommitteeMembers.add(member.knvb_id);
          }

          if (parsed.functions.length > 0 || parsed.committees.length > 0) {
            allFunctions.push(...parsed.functions);
            allCommittees.push(...parsed.committees);

            // Collect unique committee names
            parsed.committees.forEach(c => uniqueCommitteeNames.add(c.committee_name));

            result.downloaded++;
            logger.verbose(`  Found ${parsed.functions.length} functions, ${parsed.committees.length} committees`);
          } else {
            result.skipped++;
            logger.verbose(`  No functions or committees found`);
          }
        } else {
          result.skipped++;
          logger.verbose(`  No data returned`);
        }

        // Free fields + MemberHeader for ALL members (VOG, FreeScout, financial block)
        logger.verbose(`  Fetching member data from /other page...`);
        const memberData = await fetchFn.other(member.knvb_id);
        const hasAnyRemark = memberData && [
          memberData.remark1, memberData.remark2, memberData.remark3, memberData.remark4,
          memberData.remark5, memberData.remark6, memberData.remark7, memberData.remark8
        ].some(Boolean);
        if (memberData && (memberData.freescout_id || memberData.vog_datum || memberData.has_financial_block || memberData.photo_url || hasAnyRemark)) {
          allFreeFields.push(memberData);
          logger.verbose(`  Found FreeScout ID: ${memberData.freescout_id || 'none'}, VOG datum: ${memberData.vog_datum || 'none'}, Financial block: ${memberData.has_financial_block}`);
        }

        // Invoice data (only when --with-invoice flag is set)
        if (withInvoice) {
          logger.verbose(`  Fetching invoice data from /financial page...`);
          const invoiceData = await fetchFn.financial(member.knvb_id);
          if (invoiceData) {
            // Always store invoice data - we track is_default to know if custom address is set
            allInvoiceData.push(invoiceData);
          }
        }
      } catch (error) {
        incompleteMembers.push(member.knvb_id);
        const codes = error.data?.ViolationCodes;
        if (directApi && error.status === 420 && Array.isArray(codes)
            && codes.length === 1 && codes[0] === 'INVALID_PERSON_ID_INCLUDE') {
          activeIdsPromise ??= fetchActiveMemberIds(directApi, logger);
          const activeIds = await activeIdsPromise;
          if (activeIds && !activeIds.has(member.knvb_id)) {
            logger.log(`Skipping ${member.knvb_id}: no longer in Sportlink's active member list. Awaiting People sync.`);
            result.awaitingPeople++;
            return;
          }
        }
        result.errors.push({ knvb_id: member.knvb_id, message: error.message });
        logger.verbose(`  Error: ${error.message}`);
      }
    };

    try {
      if (directApi) {
        // Direct API: bounded concurrency pool (browser path stays sequential).
        const poolSize = Math.min(8, members.length);
        let next = 0;
        const workers = Array.from({ length: poolSize }, async () => {
          while (next < members.length) {
            const index = next++;
            await processMember(members[index]);
          }
        });
        await Promise.all(workers);
      } else {
        for (let i = 0; i < members.length; i++) {
          await processMember(members[i]);

          // Random delay between members to avoid rate limiting
          if (i < members.length - 1) {
            const delay = 500 + Math.random() * 1000;
            await new Promise(r => setTimeout(r, delay));
          }
        }
      }
    } finally {
      if (session) {
        await session.close();
      }
    }

    // Store to database. Every successful endpoint response is a complete snapshot
    // for that member, including an empty response. Failed endpoints retain their
    // previous rows so a transient Sportlink error cannot cause false removals.
    const storeResults = db.transaction(() => {
      const snapshotCounts = storeMemberFunctionSnapshots(db, {
        recentOnly,
        processedMemberCount: members.length,
        functions: allFunctions,
        committees: allCommittees,
        successfulFunctionMembers,
        successfulCommitteeMembers
      });
      result.functionsCount = snapshotCounts.functionsCount;
      result.committeesCount = snapshotCounts.committeesCount;

      if (!recentOnly) {
        clearMemberFreeFields(db, incompleteMembers);
        if (withInvoice) {
          clearMemberInvoiceData(db, incompleteMembers);
        }
      }

      if (allFreeFields.length > 0) {
        upsertMemberFreeFields(db, allFreeFields);
      }
      result.freeFieldsCount = allFreeFields.length;

      if (withInvoice && allInvoiceData.length > 0) {
        upsertMemberInvoiceData(db, allInvoiceData);
      }
      if (withInvoice) {
        result.invoiceDataCount = allInvoiceData.length;
      }
    });

    storeResults();

    // Create commissie records from unique committee names
    // Plus add "Verenigingsbreed" for club-level functions
    const commissies = [
      { commissie_name: 'Verenigingsbreed', sportlink_id: null }
    ];
    for (const name of uniqueCommitteeNames) {
      commissies.push({ commissie_name: name, sportlink_id: null });
    }

    if (commissies.length > 0) {
      upsertCommissies(db, commissies);
      logger.verbose(`Created/updated ${commissies.length} commissies`);
    }

    // Summary
    logger.log(`Downloaded functions for ${result.downloaded}/${result.total} members`);
    logger.log(`  Functions found: ${result.functionsCount}`);
    logger.log(`  Committee memberships found: ${result.committeesCount}`);
    logger.log(`  Unique commissies: ${commissies.length}`);
    logger.log(`  Free fields (VOG/FreeScout): ${result.freeFieldsCount}`);
    if (withInvoice) {
      logger.log(`  Invoice data records: ${result.invoiceDataCount}`);
    }

    if (result.errors.length > 0) {
      logger.log(`  Errors: ${result.errors.length}`);
      result.success = false;
    }

    return result;

  } finally {
    if (!options.db) db.close();
  }
}

module.exports = {
  runFunctionsDownload,
  loginToSportlink,
  fetchMemberGeneralData,
  fetchMemberFunctions,
  fetchMemberFunctionsDirect,
  fetchMemberTeamMemberships,
  fetchMemberDataFromOtherPage,
  fetchMemberDataFromOtherPageDirect,
  fetchMemberFinancialData,
  fetchMemberFinancialDataDirect,
  parseFunctionsResponse,
  storeMemberFunctionSnapshots,
  parseFreeFieldsResponse,
  parseInvoiceAddressResponse,
  parseInvoiceInfoResponse,
  filterRecentlyUpdated,
  selectDailyCoverageMembers
};

// CLI entry point
if (require.main === module) {
  const verbose = process.argv.includes('--verbose');
  const withInvoice = process.argv.includes('--with-invoice');
  const all = process.argv.includes('--all');
  const daysIdx = process.argv.indexOf('--days');
  const days = daysIdx !== -1 ? parseInt(process.argv[daysIdx + 1], 10) || 2 : 2;
  runFunctionsDownload({ verbose, withInvoice, recentOnly: !all, days })
    .then(result => {
      if (!result.success) process.exitCode = 1;
    })
    .catch(err => {
      console.error('Error:', err.message);
      process.exitCode = 1;
    });
}
