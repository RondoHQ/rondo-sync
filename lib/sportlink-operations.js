/**
 * Operation-level wrappers over SportlinkApi for every Sportlink interaction
 * used by rondo-sync. Each returns the same JSON shapes the browser path
 * already parses, so steps can swap transport without changing validation or
 * DB writes.
 *
 * All endpoints verified live (see ~/Code/Rondo/REFACTOR.md).
 */

class SearchModelError extends Error {}

/**
 * Build the SearchMembers payload from the self-describing filter models.
 * Models are cached per process; refetched when the server rejects the
 * payload with validation error 102 (search definition changed).
 */
class SearchMembersClient {
  constructor(api) {
    this.api = api;
    this.models = null;
  }

  async _models(force = false) {
    if (this.models && !force) return this.models;
    const [simple, extended] = await Promise.all([
      this.api.call('member/search/FilterMembersSimple'),
      this.api.call('member/search/FilterMembersExtended'),
    ]);
    this.models = { InputSimple: simple, InputExtended: extended };
    return this.models;
  }

  _apply(models, { includeInactive = false, includeUnionTeams = false, searchText = null } = {}) {
    const m = JSON.parse(JSON.stringify(models));
    const simple = m.InputSimple || {};
    // SEARCHVALUE (name or relation code)
    if (simple.SearchValue && Array.isArray(simple.SearchValue.Options)) {
      for (const opt of simple.SearchValue.Options) {
        if (opt.Name === 'SEARCHVALUE') opt.Value = searchText || null;
      }
    }
    // Member status: inactive-only search selects INACTIVE and deselects the
    // rest (mirrors selectInactiveMemberStatus in the browser path).
    if (simple.MemberStatus && Array.isArray(simple.MemberStatus.Options)) {
      for (const opt of simple.MemberStatus.Options) {
        if (includeInactive) {
          opt.IsSelected = opt.Id === 'INACTIVE';
        } else if (opt.Id === 'INACTIVE') {
          opt.IsSelected = false;
        }
      }
    }
    if (includeUnionTeams) {
      const option = [m.InputSimple, m.InputExtended]
        .map(model => model?.FetchUnionTeams?.Options?.find(item => item.Name === 'FETCHUNIONTEAMS'))
        .find(Boolean);
      if (!option) throw new SearchModelError('SearchMembers does not expose the bond team column');
      option.Value = 'true';
    }
    return { Filters: m };
  }

  /** Full member list (or filtered by searchText / includeInactive). */
  async search(opts = {}) {
    let models = await this._models();
    const body = this._apply(models, opts);
    let data;
    try {
      data = await this.api.call('member/search/SearchMembers', { body });
    } catch (err) {
      const codes = err.data && err.data.ViolationCodes;
      const isValidation = err.status === 420 && Array.isArray(codes) && codes.length > 0 && codes.every(c => String(c) === '102');
      if (!isValidation) throw err;
      // Search definition likely changed: refetch models once and retry.
      models = await this._models(true);
      data = await this.api.call('member/search/SearchMembers', { body: this._apply(models, opts) });
    }
    if (!Array.isArray(data.Members)) throw new Error('SearchMembers returned no Members array');
    return data.Members;
  }
}

/**
 * Per-member bundle — the same endpoints the browser path captures from
 * /member/member-details/<id>/{general,other,financial,functions,memberships}.
 * All fetched in parallel.
 */
async function fetchMemberBundle(api, personId) {
  const results = await api.callAll([
    { endpoint: 'member/persondata/MemberPersonData', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/persondata/MemberCommunication', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/persondata/MemberAddresses', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/MemberParentalInfo', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/MemberHeader', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/remarks/MemberFreeFields', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/function/MemberFunctions', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/function/MemberCommittees', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/team/MemberTeams', opts: { params: { PublicPersonId: personId, ShowInactive: 'true' } } },
    { endpoint: 'member/financial/MemberPaymentInvoiceAddress', opts: { params: { PublicPersonId: personId } } },
    { endpoint: 'member/financial/MemberPaymentInvoiceInformation', opts: { params: { PublicPersonId: personId } } },
  ]);
  const [
    personData, communication, addresses, parentalInfo, memberHeader,
    freeFields, functions, committees, teams,
    invoiceAddress, invoiceInformation,
  ] = results;
  return {
    personData, communication, addresses, parentalInfo, memberHeader,
    freeFields, functions, committees, teams,
    invoiceAddress, invoiceInformation,
  };
}

/** Union + club team lists (same validation as download-teams-from-sportlink). */
async function fetchTeamLists(api) {
  const [union, club] = await api.callAll([
    { endpoint: 'team/UnionTeams' },
    { endpoint: 'team/ClubTeams' },
  ]);
  if (!Array.isArray(union.Team)) throw new Error('Incomplete UnionTeams response');
  if (!Array.isArray(club.Team)) throw new Error('Incomplete ClubTeams response');
  return { unionTeams: union.Team, clubTeams: club.Team };
}

/** Players + staff for one team. isUnion picks the union-team endpoints. */
async function fetchTeamRoster(api, teamId, { isUnion = false } = {}) {
  const playerEndpoint = isUnion ? 'team/teamperson/UnionTeamPlayers' : 'team/teamperson/ClubTeamPlayers';
  const staffEndpoint = isUnion ? 'team/teamperson/UnionTeamNonPlayers' : 'team/teamperson/ClubTeamNonPlayers';
  const [players, staff] = await api.callAll([
    { endpoint: playerEndpoint, opts: { params: { PublicTeamId: teamId } } },
    { endpoint: staffEndpoint, opts: { params: { PublicTeamId: teamId } } },
  ]);
  if (!Array.isArray(players.Person)) throw new Error(`Incomplete ${playerEndpoint} response`);
  if (!Array.isArray(staff.Person)) throw new Error(`Incomplete ${staffEndpoint} response`);
  return { players: players.Person, staff: staff.Person };
}

/** Discipline cases, player tab (same response shape as the browser capture). */
async function fetchDisciplineCases(api) {
  const filters = await api.call('competition/discipline/DisciplineFilters');
  if (!filters.DateFrom || !filters.DateTo) throw new Error('DisciplineFilters missing DateFrom/DateTo');
  const data = await api.call('competition/discipline/DisciplineClubCasesPlayer', {
    params: { DateFrom: filters.DateFrom, DateTo: filters.DateTo },
  });
  if (!Array.isArray(data.Cases)) throw new Error('DisciplineClubCasesPlayer returned no Cases array');
  return data.Cases;
}

/** Club directory search (maintenance/addressbook), as used by lib/club-directory.js. */
async function searchClubs(api, query, field = 'name') {
  return api.call('maintenance/addressbook/ClubSearchList', {
    params: {
      CityName: field === 'city' ? query : '',
      ClubName: field === 'name' ? query : '',
      CommunityName: '',
      DistrictId: '-1',
      OrganizationId: '',
      ShowLiquidated: 'false',
    },
  });
}

async function clubDetail(api, orgId, clubName) {
  return api.call('maintenance/addressbook/ClubOfficials', {
    params: {
      DistrictId: '-1',
      FunctionId: '-1',
      LastName: '',
      OrganizationId: orgId,
      OrganizationName: orgId + ' - ' + clubName,
    },
  });
}

/** Photo metadata + bytes (binaries CDN URL is public/signed). */
async function fetchPhoto(api, personId, { maxBytes = 10 * 1024 * 1024 } = {}) {
  const header = await api.call('member/MemberHeader', { params: { PublicPersonId: personId } });
  const photo = header.Photo || {};
  if (!photo.Url) return { sha256: 'none', photoDate: photo.PhotoDate || null, bytes: null };
  const url = new URL(photo.Url);
  if (url.protocol !== 'https:') throw new Error('Sportlink returned a non-HTTPS photo URL');
  const res = await fetch(url.href, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Photo download failed (HTTP ${res.status})`);
  const type = res.headers.get('content-type') || '';
  if (!/^image\/(jpeg|png|gif|webp)/i.test(type)) throw new Error(`Unexpected photo content-type: ${type}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > maxBytes) throw new Error('Unexpected Sportlink photo size');
  const crypto = require('crypto');
  return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), photoDate: photo.PhotoDate || null, bytes: buf };
}

module.exports = {
  SearchMembersClient,
  fetchMemberBundle,
  fetchTeamLists,
  fetchTeamRoster,
  fetchDisciplineCases,
  searchClubs,
  clubDetail,
  fetchPhoto,
};
