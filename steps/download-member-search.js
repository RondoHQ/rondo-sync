const { SPORTLINK_ORIGIN } = require('../lib/sportlink-urls');
const { selectInactiveMemberStatus } = require('./download-inactive-members');
const { SportlinkApi } = require('../lib/sportlink-api');
const { SearchMembersClient } = require('../lib/sportlink-operations');

/** Validate a targeted SearchMembers response without mistaking missing data for empty values. */
function readMemberSearchResult(data, knvbId) {
  if (!Array.isArray(data?.Members)) {
    throw new Error('SearchMembers returned an incomplete member list');
  }
  const matches = data.Members.filter(member => member?.PublicPersonId === knvbId);
  if (matches.length === 0) return null;
  if (matches.length !== 1) throw new Error(`SearchMembers returned multiple records for ${knvbId}`);
  const member = matches[0];
  for (const field of ['KernelGameActivities', 'AgeClassDescription']) {
    if (!Object.hasOwn(member, field) || (member[field] !== null && typeof member[field] !== 'string')) {
      throw new Error(`SearchMembers omitted or returned an invalid ${field} for ${knvbId}`);
    }
  }
  return member;
}

/** Direct-API targeted member lookup (no browser). Same result shape. */
async function fetchMemberSearchDataDirect(api, knvbId, logger, { includeInactiveFirst = false } = {}) {
  const search = new SearchMembersClient(api);
  const order = includeInactiveFirst ? [true, false] : [false, true];
  for (const inactive of order) {
    try {
      const members = await search.search({ searchText: knvbId, includeInactive: inactive });
      const member = readMemberSearchResult({ Members: members }, knvbId);
      if (member) return member;
      logger?.verbose?.(`No exact ${inactive ? 'inactive' : 'active'} SearchMembers match for ${knvbId}`);
    } catch (err) {
      if (err.status !== 420) throw err;
      logger?.verbose?.(`Search (inactive=${inactive}) failed for ${knvbId}: ${err.message}`);
    }
  }
  throw new Error(`SearchMembers did not return ${knvbId}; individual sync stopped`);
}

/**
 * Fetch one complete, current member record using the same search as the People import.
 * Uses the direct API by default; pass a Playwright `page` to keep the browser path.
 */
async function fetchMemberSearchData(pageOrApi, knvbId, logger, { session, api, direct } = {}) {
  const useDirect = direct !== false && !(pageOrApi && typeof pageOrApi.goto === 'function');
  if (useDirect) {
    const a = (api || pageOrApi) instanceof SportlinkApi ? (api || pageOrApi) : new SportlinkApi({ log: logger?.verbose?.bind(logger?.verbose) });
    try {
      return await fetchMemberSearchDataDirect(a, knvbId, logger);
    } catch (err) {
      if (direct === true) throw err;
      if (!(pageOrApi && typeof pageOrApi.goto === 'function')) throw err; // no browser page to fall back to
      logger?.verbose?.(`Direct search failed (${err.message}); falling back to browser path`);
    }
  }
  const page = pageOrApi;
  for (const inactive of [false, true]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await page.goto(`${SPORTLINK_ORIGIN}/member/search`, { waitUntil: 'domcontentloaded', timeout: 45000 });
        if (!page.url().includes('/member/search')) {
          if (!session || attempt > 0) throw new Error('Sportlink redirected away from member search');
          await session.relogin();
          page = await session.getPage();
          await page.goto(`${SPORTLINK_ORIGIN}/member/search`, { waitUntil: 'domcontentloaded', timeout: 45000 });
        }
        if (inactive) {
          await selectInactiveMemberStatus(page);
        } else {
          await page.waitForSelector('#btnShowMore:not([disabled])', { timeout: 20000 });
          await page.click('#btnShowMore');
        }
        break;
      } catch (error) {
        if (attempt > 0) throw error;
        logger.verbose(`Member search panel unavailable; retrying once: ${error.message}`);
      }
    }
    await page.waitForSelector('#scFetchUnionTeams_input', { timeout: 20000 });
    await page.check('#scFetchUnionTeams_input');
    await page.fill('input[name="SEARCHVALUE"]', knvbId);
    const [response] = await Promise.all([
      page.waitForResponse(
        resp => resp.url().includes('/navajo/entity/common/clubweb/member/search/SearchMembers')
          && resp.request().method() === 'POST',
        { timeout: 60000 }
      ),
      page.click('#btnSearch')
    ]);
    if (!response.ok()) throw new Error(`SearchMembers failed (${response.status()}) for ${knvbId}`);
    const member = readMemberSearchResult(await response.json(), knvbId);
    if (member) return member;
    logger.verbose(`No exact ${inactive ? 'inactive' : 'active'} SearchMembers match for ${knvbId}`);
  }
  throw new Error(`SearchMembers did not return ${knvbId}; individual sync stopped`);
}

module.exports = { fetchMemberSearchData, readMemberSearchResult, fetchMemberSearchDataDirect };
