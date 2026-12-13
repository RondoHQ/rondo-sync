const test = require('node:test');
const assert = require('node:assert/strict');
const { planRondoSponsorSync } = require('../lib/sponsit-rondo-sync');
const { applyPlan } = require('../steps/sync-sponsit-to-rondo-club');

function record(overrides = {}) {
  return {
    contact: { id: 10, type: 'company', name: 'Example BV', status: { code: 'sponsor' } },
    people: [{ id: 20, firstname: 'Jan', lastname: 'Jansen', email1: 'jan@example.test' }],
    addresses: [],
    ...overrides
  };
}

test('matches an existing member without overwriting member-owned fields', () => {
  const member = { id: 7, fields: { person_type: 'member', first_name: 'Jan', last_name: 'Jansen', email_1: 'JAN@example.test' } };
  const plan = planRondoSponsorSync([record()], [member], []);
  assert.equal(plan.people.updates.length, 0);
  assert.equal(plan.people.unchanged.length, 1);
  assert.equal(plan.people.unchanged[0].strategy, 'email_and_identity');
  assert.equal(plan.sponsors.creates.length, 1);
  assert.equal(plan.sponsors.creates[0].desired.fields.contacts[0].person_id, 7);
});

test('new external contact and company are planned separately', () => {
  const plan = planRondoSponsorSync([record()], [], []);
  assert.equal(plan.people.creates.length, 1);
  assert.equal(plan.people.creates[0].candidate.fields.person_type, 'contact');
  assert.equal(plan.sponsors.creates.length, 1);
  assert.deepEqual(plan.sponsors.creates[0].desired.fields.contacts, []);
});

test('stable relationship source ID leaves a current company unchanged', () => {
  const person = { id: 7, fields: { person_type: 'contact', first_name: 'Jan', last_name: 'Jansen', email_1: 'jan@example.test' } };
  const sponsor = {
    id: 70,
    title: 'Example BV',
    status: 'publish',
    fields: {
      sponsor_type: 'organization',
      sponsor_role: 'awc_sponsor',
      sponsit_contact_id: '10',
      contacts: [{
        person_id: 7,
        contact_role: 'Contactpersoon',
        is_primary: true,
        receives_pass: true,
        is_primary_pass: true,
        sponsit_person_id: '20'
      }]
    }
  };
  const plan = planRondoSponsorSync([record()], [person], [sponsor]);
  assert.equal(plan.people.unchanged[0].strategy, 'sponsor_relationship');
  assert.equal(plan.sponsors.updates.length, 0);
  assert.equal(plan.sponsors.unchanged.length, 1);
});

test('shared Sponsit emails with different names remain separate stable people', () => {
  const second = record({
    contact: { id: 11, type: 'company', name: 'Other BV', status: { code: 'sponsor' } },
    people: [{ id: 21, firstname: 'Piet', lastname: 'Pieters', email1: 'jan@example.test' }]
  });
  const plan = planRondoSponsorSync([record(), second], [], []);
  assert.equal(plan.people.quarantined.length, 0);
  assert.equal(plan.people.creates.length, 2);
  assert.equal(plan.sponsors.creates.length, 2);
});

test('same person identity across sponsors resolves to one person', () => {
  const second = record({
    contact: { id: 11, type: 'company', name: 'Other BV', status: { code: 'sponsor' } },
    people: [{ id: 21, firstname: 'Jan', lastname: 'Jansen', email1: 'jan@example.test' }]
  });
  const plan = planRondoSponsorSync([record(), second], [], []);
  assert.equal(plan.people.creates.length, 1);
  assert.equal(plan.people.creates[0].aliases.length, 2);
  const relations = plan.companies.flatMap((company) => company.people.map((person) => person.relation));
  assert.equal(relations.filter((relation) => relation.is_primary_pass).length, 1);
});

test('manual primary pass remains primary over a Sponsit relationship', () => {
  const member = { id: 7, fields: { person_type: 'member', first_name: 'Jan', last_name: 'Jansen', email_1: 'jan@example.test' } };
  const manualBusinessclub = {
    id: 71,
    title: 'Leden van verdienste',
    status: 'publish',
    fields: {
      sponsor_role: 'businessclub',
      sponsit_contact_id: '',
      contacts: [{ person_id: 7, receives_pass: true, is_primary_pass: true }]
    }
  };

  const plan = planRondoSponsorSync([record()], [member], [manualBusinessclub]);
  assert.equal(plan.sponsors.creates[0].desired.fields.contacts[0].is_primary_pass, false);
});

test('WordPress title entity encoding does not trigger a sponsor update', () => {
  const source = record({
    contact: { id: 10, type: 'company', name: "Example & Partner's", status: { code: 'sponsor' } }
  });
  const person = { id: 7, fields: { person_type: 'contact', first_name: 'Jan', last_name: 'Jansen', email_1: 'jan@example.test' } };
  const sponsor = {
    id: 70,
    title: 'Example &#038; Partner&#8217;s',
    status: 'publish',
    fields: {
      sponsor_type: 'organization',
      sponsor_role: 'awc_sponsor',
      sponsit_contact_id: '10',
      website: '',
      contacts: [{
        person_id: 7,
        contact_role: 'Contactpersoon',
        is_primary: true,
        receives_pass: true,
        is_primary_pass: true,
        sponsit_person_id: '20'
      }]
    }
  };

  const plan = planRondoSponsorSync([source], [person], [sponsor]);
  assert.equal(plan.sponsors.updates.length, 0);
  assert.equal(plan.sponsors.unchanged.length, 1);
});

test('only Sponsit-owned missing companies are archived', () => {
  const owned = { id: 1, status: 'publish', fields: { sponsit_contact_id: '99' } };
  const manual = { id: 2, status: 'publish', fields: {} };
  const plan = planRondoSponsorSync([record()], [], [owned, manual]);
  assert.deepEqual(plan.sponsors.archives.map((sponsor) => sponsor.id), [1]);
});

test('clears legacy sponsor fields when the final active Sponsit relation is archived', () => {
  const person = {
    id: 7,
    fields: { person_type: 'contact', is_sponsor: true, sponsor_pass_variant: 'businessclub' }
  };
  const owned = {
    id: 70,
    status: 'publish',
    fields: { sponsit_contact_id: '99', contacts: [{ person_id: 7, sponsit_person_id: 'contact:99' }] }
  };
  const plan = planRondoSponsorSync([], [person], [owned]);
  assert.deepEqual(plan.people.deactivations, [{
    person,
    fields: { is_sponsor: false, sponsor_pass_variant: '' },
    archiveSponsorIds: [70]
  }]);
});

test('preserves legacy sponsor fields while another active sponsor relation remains', () => {
  const person = {
    id: 7,
    fields: { person_type: 'contact', is_sponsor: true, sponsor_pass_variant: 'businessclub' }
  };
  const removed = {
    id: 70,
    status: 'publish',
    fields: { sponsit_contact_id: '99', contacts: [{ person_id: 7, sponsit_person_id: 'contact:99' }] }
  };
  const manual = {
    id: 71,
    status: 'publish',
    fields: { sponsit_contact_id: '', contacts: [{ person_id: 7 }] }
  };
  const plan = planRondoSponsorSync([], [person], [removed, manual]);
  assert.equal(plan.people.deactivations.length, 0);
});

test('apply creates a sponsor before atomically creating its person relation', async () => {
  const requests = [];
  const plan = planRondoSponsorSync([record()], [], []);
  const result = await applyPlan(plan, {
    request: async (endpoint, method, body) => {
      requests.push([endpoint, method, body]);
      if (endpoint === 'rondo/v1/sponsors') return { body: { id: 84 } };
      if (endpoint === 'rondo/v1/sponsors/84/contacts') {
        return { body: { fields: { contacts: [{ person_id: 42, sponsit_person_id: '20' }] } } };
      }
      return { body: {} };
    }
  });

  assert.equal(result.peopleCreated, 1);
  assert.equal(result.companiesCreated, 1);
  assert.equal(result.relationsWritten, 1);
  assert.equal(requests[0][0], 'rondo/v1/sponsors');
  assert.equal(requests[1][0], 'rondo/v1/sponsors/84/contacts');
  assert.equal(requests[2][0], 'rondo/v1/sponsors/84');
  assert.equal(requests[2][2].fields.contacts[0].person_id, 42);
  assert.equal(requests.some(([endpoint]) => endpoint === 'wp/v2/people'), false);
});

for (const keepPrevious of [false, true]) {
  test(`switches the primary contact after creation and ${keepPrevious ? 'retains' : 'removes'} the previous relation`, async () => {
    const previous = { person_id: 7, sponsit_person_id: '20', is_primary: true, receives_pass: true, is_primary_pass: true };
    const sponsor = {
      id: 84,
      title: 'Example BV',
      status: 'publish',
      fields: { sponsor_type: 'organization', sponsor_role: 'awc_sponsor', sponsit_contact_id: '10', contacts: [previous] }
    };
    const source = record();
    if (!keepPrevious) source.people = [];
    source.people.unshift({ id: 21, firstname: 'Piet', lastname: 'Pieters', email1: 'piet@example.test' });
    const plan = planRondoSponsorSync([source], [], [sponsor]);
    assert.equal(plan.sponsors.updates.length, 1);
    const requests = [];
    const result = await applyPlan(plan, {
      request: async (endpoint, method, body) => {
        requests.push([endpoint, method]);
        if (method === 'POST') {
          // Rondo appends to the current list and defaults primary to true only for the first contact.
          const contacts = sponsor.fields.contacts;
          if (body.is_primary && contacts.some(contact => contact.is_primary)) throw new Error('Duplicate primary');
          const added = { ...body, person_id: 42, is_primary: body.is_primary ?? !contacts.length };
          return { body: { fields: { contacts: [...contacts, added] } } };
        }
        sponsor.fields.contacts = body.fields.contacts;
        return { body: sponsor };
      }
    });

    assert.deepEqual(result.errors, []);
    assert.deepEqual(requests, [['rondo/v1/sponsors/84/contacts', 'POST'], ['rondo/v1/sponsors/84', 'PATCH']]);
    assert.deepEqual(sponsor.fields.contacts.map(c => [c.person_id, c.is_primary, c.is_primary_pass]),
      keepPrevious ? [[42, true, true], [7, false, true]] : [[42, true, true]]);
    const next = planRondoSponsorSync([source], [], [sponsor]);
    assert.equal(next.people.creates.length, 0);
    assert.equal(next.sponsors.updates.length, 0);
  });
}

test('failed atomic contact creation cannot leave a standalone person', async () => {
  const requests = [];
  const plan = planRondoSponsorSync([record()], [], []);
  const result = await applyPlan(plan, {
    request: async (endpoint, method, body) => {
      requests.push([endpoint, method, body]);
      if (endpoint === 'rondo/v1/sponsors') return { body: { id: 84 } };
      throw new Error('Contact relation failed');
    }
  });
  assert.equal(result.peopleCreated, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(requests.some(([endpoint]) => endpoint === 'wp/v2/people'), false);
});

test('logo import downloads from Sponsit and uploads only after the sponsor exists', async () => {
  const source = record();
  source.contact.logo = { id: 117280, filename: 'Example logo.jpg' };
  const plan = planRondoSponsorSync([source], [], []);
  const calls = [];
  const result = await applyPlan(plan, {
    request: async (endpoint) => {
      calls.push(endpoint);
      if (endpoint === 'rondo/v1/sponsors') return { body: { id: 84 } };
      if (endpoint === 'rondo/v1/sponsors/84/contacts') {
        return { body: { fields: { contacts: [{ person_id: 42, sponsit_person_id: '20' }] } } };
      }
      return { body: {} };
    },
    downloadSponsorLogo: async (logo) => {
      calls.push(`download:${logo.sourceId}`);
      return { buffer: Buffer.from('image'), contentType: 'image/jpeg' };
    },
    uploadSponsorLogo: async (sponsorId, logo) => {
      calls.push(`upload:${sponsorId}:${logo.sourceId}`);
      return { body: { logo_attachment_id: 99 } };
    }
  });

  assert.equal(result.logosImported, 1);
  assert.ok(calls.indexOf('rondo/v1/sponsors') < calls.indexOf('download:117280'));
  assert.ok(calls.includes('upload:84:117280'));
});

test('matching Sponsit logo ID and an attached logo prevent a redundant import', () => {
  const source = record();
  source.contact.logo = { id: 117280, filename: 'Example logo.jpg' };
  const sponsor = {
    id: 84,
    title: 'Example BV',
    status: 'publish',
    logo_attachment_id: 99,
    fields: {
      sponsor_type: 'organization',
      sponsor_role: 'awc_sponsor',
      sponsit_contact_id: '10',
      sponsit_logo_id: '117280',
      website: '',
      contacts: []
    }
  };
  const plan = planRondoSponsorSync([source], [], [sponsor]);
  const item = [...plan.sponsors.updates, ...plan.sponsors.unchanged][0];
  assert.equal(item.logoNeedsImport, false);
});

test('an existing manual logo is not overwritten by Sponsit', () => {
  const source = record();
  source.contact.logo = { id: 117280, filename: 'Example logo.jpg' };
  const sponsor = {
    id: 84,
    title: 'Example BV',
    status: 'publish',
    logo_attachment_id: 99,
    fields: {
      sponsor_type: 'organization',
      sponsor_role: 'awc_sponsor',
      sponsit_contact_id: '10',
      website: '',
      contacts: []
    }
  };
  const plan = planRondoSponsorSync([source], [], [sponsor]);
  const item = [...plan.sponsors.updates, ...plan.sponsors.unchanged][0];
  assert.equal(item.logoNeedsImport, false);
});

test('archiving a company clears its legacy role without deleting the person', async () => {
  const person = { id: 7, fields: { is_sponsor: '1', sponsor_pass_variant: 'businessclub' } };
  const sponsor = {
    id: 42,
    status: 'publish',
    fields: { sponsit_contact_id: '99', contacts: [{ person_id: 7, sponsit_person_id: 'contact:99' }] }
  };
  const plan = planRondoSponsorSync([], [person], [sponsor]);
  const requests = [];
  const result = await applyPlan(plan, { request: async (...args) => { requests.push(args); return { body: {} }; } });
  assert.equal(result.companiesArchived, 1);
  assert.equal(result.peopleDeactivated, 1);
  assert.deepEqual(requests[0].slice(0, 3), ['rondo/v1/sponsors/42', 'DELETE', null]);
  assert.deepEqual(requests[1].slice(0, 3), [
    'wp/v2/people/7',
    'PATCH',
    { fields: { is_sponsor: false, sponsor_pass_variant: '' } }
  ]);
  assert.equal(requests.some(([endpoint]) => endpoint === 'wp/v2/people'), false);
});

test('does not clear a legacy role when its sponsor archive fails', async () => {
  const person = { id: 7, fields: { is_sponsor: true, sponsor_pass_variant: 'businessclub' } };
  const sponsor = {
    id: 42,
    status: 'publish',
    fields: { sponsit_contact_id: '99', contacts: [{ person_id: 7, sponsit_person_id: 'contact:99' }] }
  };
  const plan = planRondoSponsorSync([], [person], [sponsor]);
  const requests = [];
  const result = await applyPlan(plan, {
    request: async (...args) => {
      requests.push(args);
      throw new Error('Archive failed');
    }
  });
  assert.equal(result.companiesArchived, 0);
  assert.equal(result.peopleDeactivated, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(requests.length, 1);
});
