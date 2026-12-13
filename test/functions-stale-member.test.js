const test = require('node:test');
const assert = require('node:assert/strict');
const {
  openDb, upsertMembers, getActiveTrackedMembers,
  upsertMemberFunctions, getMemberFunctions, upsertMemberCommittees, getMemberCommittees,
  upsertMemberFreeFields, getMemberFreeFieldsByKnvbId,
  upsertMemberInvoiceData, getMemberInvoiceDataByKnvbId
} = require('../lib/rondo-club-db');
const { runFunctionsDownload } = require('../steps/download-functions-from-sportlink');

function fixture(t, { rejected = ['ZP-1'], roster = ['ACTIVE'], status = 420, codes = ['INVALID_PERSON_ID_INCLUDE'] } = {}) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const ids = ['ACTIVE', ...rejected];
  upsertMembers(db, ids.map(knvb_id => ({ knvb_id, data: { fields: { knvb_id } } })));
  db.exec('UPDATE rondo_club_members SET rondo_club_id = id');
  upsertMemberFunctions(db, ids.map(knvb_id => ({ knvb_id, function_description: 'Coach', is_active: true })));
  upsertMemberCommittees(db, ids.map(knvb_id => ({ knvb_id, committee_name: 'Bestuur', role_name: 'Lid', is_active: true })));
  upsertMemberFreeFields(db, ids.map(knvb_id => ({ knvb_id, remark1: 'old' })));
  upsertMemberInvoiceData(db, ids.map(knvb_id => ({ knvb_id, invoice_street: 'Old' })));

  const logs = [];
  const logger = { log: line => logs.push(line), verbose() {} };
  const api = {
    searches: 0,
    async call(endpoint) {
      if (endpoint === 'member/search/SearchMembers') {
        this.searches++;
        if (roster instanceof Error) throw roster;
        return { Members: roster.map(PublicPersonId => ({ PublicPersonId })) };
      }
      return {};
    },
    async callAll([first]) {
      if (rejected.includes(first.opts.params.PublicPersonId)) {
        throw Object.assign(new Error('Rejected member'), { status, data: { ViolationCodes: codes } });
      }
      switch (first.endpoint) {
        case 'member/function/MemberFunctions': return [{ Function: [] }, { Committee: [] }];
        case 'member/remarks/MemberFreeFields': return [{ FreeFields: { Remarks8: { Value: null } } }, {}];
        case 'member/financial/MemberPaymentInvoiceAddress': return [{ Address: { StreetName: 'New' } }, {}];
        default: throw new Error('Unexpected request');
      }
    }
  };
  return { db, api, logs, run: () => runFunctionsDownload({ db, api, logger, direct: true, withInvoice: true, recentOnly: false }) };
}

test('full download verifies missing IDs once, keeps their snapshots and refreshes other members', async t => {
  const { db, api, logs, run } = fixture(t, { rejected: ['ZP-1', 'OLD002'] });
  const result = await run();
  assert.deepEqual(result.errors, []);
  assert.equal(result.success, true);
  assert.equal(result.awaitingPeople, 2);
  assert.equal(api.searches, 1);
  assert.equal(logs.filter(line => line.includes('Awaiting People sync')).length, 2);
  assert.equal(getActiveTrackedMembers(db).length, 3);
  assert.equal(getMemberFunctions(db, 'ZP-1')[0].function_description, 'Coach');
  assert.equal(getMemberCommittees(db, 'ZP-1')[0].committee_name, 'Bestuur');
  assert.equal(getMemberFreeFieldsByKnvbId(db, 'ZP-1').remark1, 'old');
  assert.equal(getMemberInvoiceDataByKnvbId(db, 'ZP-1').invoice_street, 'Old');
  assert.deepEqual(getMemberFunctions(db, 'ACTIVE'), []);
  assert.deepEqual(getMemberCommittees(db, 'ACTIVE'), []);
  assert.equal(getMemberFreeFieldsByKnvbId(db, 'ACTIVE'), null);
  assert.equal(getMemberInvoiceDataByKnvbId(db, 'ACTIVE').invoice_street, 'New');
});

test('a rejected active ID or an inconclusive roster check remains an error', async t => {
  for (const roster of [['ACTIVE', 'ZP-1'], [], ['ACTIVE', null], ['ACTIVE', 'ACTIVE'], new Error('offline')]) {
    const { api, run } = fixture(t, { roster });
    const result = await run();
    assert.equal(api.searches, 1);
    assert.equal(result.success, false);
    assert.deepEqual(result.errors, [{ knvb_id: 'ZP-1', message: 'Rejected member' }]);
  }
});

test('other failures never trigger a roster check or discard cached fields', async t => {
  for (const options of [{ status: 503 }, { codes: ['OTHER'] }, { codes: ['INVALID_PERSON_ID_INCLUDE', 'OTHER'] }]) {
    const { api, db, run } = fixture(t, options);
    const result = await run();
    assert.equal(api.searches, 0);
    assert.equal(result.success, false);
    assert.equal(getMemberFreeFieldsByKnvbId(db, 'ZP-1').remark1, 'old');
    assert.equal(getMemberInvoiceDataByKnvbId(db, 'ZP-1').invoice_street, 'Old');
  }
});
