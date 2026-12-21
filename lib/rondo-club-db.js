const path = require('path');
const Database = require('better-sqlite3');
const { stableStringify, computeHash } = require('./utils');
const { isSafeParentToMemberTransition } = require('./parent-person-resolution');

const DEFAULT_DB_PATH = path.join(process.cwd(), 'data', 'rondo-sync.sqlite');
const FREE_FIELD_SOURCES = [
  'Remarks1',
  'Remarks2',
  'Remarks3',
  'Remarks4',
  'Remarks5',
  'Remarks6',
  'Remarks7',
  'Remarks8'
];

const RETIRED_CACHED_PERSON_FIELDS = new Set([
  'birth_year',
  'factuur_email',
  'factuur_referentie'
]);

function canonicalizeCachedFieldValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeCachedFieldValue);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }

  const canonical = {};
  for (const [identifier, child] of Object.entries(value)) {
    const canonicalIdentifier = identifier.replace(/-/g, '_');
    if (!(canonicalIdentifier in canonical) || identifier === canonicalIdentifier) {
      canonical[canonicalIdentifier] = canonicalizeCachedFieldValue(child);
    }
  }
  return canonical;
}

function migrateCachedAcfEnvelope(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.hasOwn(payload, 'acf')) {
    return { payload, changed: false };
  }

  const legacyFields = canonicalizeCachedFieldValue(payload.acf || {});
  for (const identifier of RETIRED_CACHED_PERSON_FIELDS) {
    delete legacyFields[identifier];
  }
  const existingFields = canonicalizeCachedFieldValue(payload.fields || {});
  const migrated = { ...payload, fields: { ...legacyFields, ...existingFields } };
  delete migrated.acf;
  return { payload: migrated, changed: true };
}

function migrateLegacyCachedFieldPayloads(db) {
  const memberRows = db.prepare(`
    SELECT id, data_json
    FROM rondo_club_members
    WHERE data_json LIKE '%"acf"%'
  `).all();
  const parentRows = db.prepare(`
    SELECT id, data_json
    FROM rondo_club_parents
    WHERE data_json LIKE '%"acf"%'
  `).all();
  const updateMember = db.prepare('UPDATE rondo_club_members SET data_json = ? WHERE id = ?');
  const updateParent = db.prepare('UPDATE rondo_club_parents SET data_json = ? WHERE id = ?');

  db.transaction(() => {
    for (const row of memberRows) {
      const result = migrateCachedAcfEnvelope(JSON.parse(row.data_json));
      if (result.changed) updateMember.run(stableStringify(result.payload), row.id);
    }
    for (const row of parentRows) {
      const document = JSON.parse(row.data_json);
      const result = migrateCachedAcfEnvelope(document.data || document);
      if (!result.changed) continue;
      const migrated = document.data
        ? { ...document, data: result.payload }
        : result.payload;
      updateParent.run(stableStringify(migrated), row.id);
    }
  })();
}

/**
 * Compute SHA-256 hash of member data for change detection.
 * Uses KNVB ID as stable identifier (email can change).
 */
function computeSourceHash(knvbId, data) {
  const payload = stableStringify({ knvb_id: knvbId, data: data || {} });
  return computeHash(payload);
}

/**
 * Phase 211 migration: rename contact tracking columns to match fixed canonical field names.
 * email -> email_1, email2 -> email_2, mobile -> mobile_1, phone -> telephone_1.
 * Adds new mobile_2 and telephone_2 tracking columns.
 * Old columns are kept (SQLite limitation without table recreate; harmless).
 */
function migrateContactTrackingColumns(db, memberColumns) {
  const hasOld = memberColumns.some(col => col.name === 'email_rondo_club_modified');
  const hasNew = memberColumns.some(col => col.name === 'email_1_rondo_club_modified');

  if (!hasOld || hasNew) {
    return; // Already migrated or fresh install without old columns
  }

  // Add new columns
  const newColumns = [
    'email_1_rondo_club_modified', 'email_1_sportlink_modified',
    'email_2_rondo_club_modified', 'email_2_sportlink_modified',
    'mobile_1_rondo_club_modified', 'mobile_1_sportlink_modified',
    'mobile_2_rondo_club_modified', 'mobile_2_sportlink_modified',
    'telephone_1_rondo_club_modified', 'telephone_1_sportlink_modified',
    'telephone_2_rondo_club_modified', 'telephone_2_sportlink_modified'
  ];

  for (const col of newColumns) {
    db.exec(`ALTER TABLE rondo_club_members ADD COLUMN ${col} TEXT`);
  }

  // Copy data from old columns to new columns
  db.exec(`
    UPDATE rondo_club_members SET
      email_1_rondo_club_modified = email_rondo_club_modified,
      email_1_sportlink_modified = email_sportlink_modified,
      email_2_rondo_club_modified = email2_rondo_club_modified,
      email_2_sportlink_modified = email2_sportlink_modified,
      mobile_1_rondo_club_modified = mobile_rondo_club_modified,
      mobile_1_sportlink_modified = mobile_sportlink_modified,
      telephone_1_rondo_club_modified = phone_rondo_club_modified,
      telephone_1_sportlink_modified = phone_sportlink_modified
  `);
  // mobile_2 and telephone_2 are new — initialized as NULL (no old data to copy)
}

/**
 * Migrate stadion_* tables to rondo_club_* (Phase 41).
 * Uses CREATE+INSERT+DROP pattern to avoid concurrent access bugs.
 * Idempotent: skips if rondo_club_members table does not exist.
 */
function migrateStadionToRondoClub(db) {
  // Idempotency check: if stadion_members doesn't exist, migration already done
  const tableExists = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='stadion_members'"
  ).get();

  if (!tableExists) {
    return; // Already migrated or fresh install
  }

  // Get current schema for rondo_club_members (includes all historical ALTER TABLE additions)
  const currentMemberSchema = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='rondo_club_members'"
  ).get()?.sql || '';

  // Extract column list from current schema to ensure we don't miss any columns
  const memberColumns = db.prepare('PRAGMA table_info(stadion_members)').all();
  const memberColumnList = memberColumns.map(col => {
    if (col.name === 'stadion_id') return 'stadion_id as rondo_club_id';
    if (col.name.endsWith('_stadion_modified')) {
      const newName = col.name.replace('_stadion_modified', '_rondo_club_modified');
      return `${col.name} as ${newName}`;
    }
    return col.name;
  }).join(', ');

  const memberTargetColumns = memberColumns.map(col => {
    if (col.name === 'stadion_id') return 'rondo_club_id';
    if (col.name.endsWith('_stadion_modified')) {
      return col.name.replace('_stadion_modified', '_rondo_club_modified');
    }
    return col.name;
  }).join(', ');

  // Run migration inside transaction with foreign keys disabled
  db.pragma('foreign_keys = OFF');

  db.transaction(() => {
    // 1. MIGRATE rondo_club_members to rondo_club_members
    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_members (
        id INTEGER PRIMARY KEY,
        knvb_id TEXT NOT NULL UNIQUE,
        rondo_club_id INTEGER,
        email TEXT,
        data_json TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_synced_at TEXT,
        last_synced_hash TEXT,
        created_at TEXT NOT NULL,
        person_image_date TEXT,
        photo_state TEXT DEFAULT 'no_photo' CHECK(photo_state IN ('no_photo', 'pending_download', 'downloaded', 'pending_upload', 'synced', 'pending_delete', 'error')),
        photo_state_updated_at TEXT,
        photo_url TEXT,
        photo_date TEXT,
        email_rondo_club_modified TEXT,
        email_sportlink_modified TEXT,
        email2_rondo_club_modified TEXT,
        email2_sportlink_modified TEXT,
        mobile_rondo_club_modified TEXT,
        mobile_sportlink_modified TEXT,
        phone_rondo_club_modified TEXT,
        phone_sportlink_modified TEXT,
        datum_vog_rondo_club_modified TEXT,
        datum_vog_sportlink_modified TEXT,
        freescout_id_rondo_club_modified TEXT,
        freescout_id_sportlink_modified TEXT,
        financiele_blokkade_rondo_club_modified TEXT,
        financiele_blokkade_sportlink_modified TEXT,
        sync_origin TEXT,
        tracked_fields_hash TEXT,
        huidig_vrijwilliger INTEGER DEFAULT 0
      )
    `);

    db.exec(`INSERT INTO rondo_club_members (${memberTargetColumns}) SELECT ${memberColumnList} FROM stadion_members`);
    db.exec('DROP TABLE stadion_members');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_members_hash
        ON rondo_club_members (source_hash, last_synced_hash);
      CREATE INDEX IF NOT EXISTS idx_rondo_club_members_email
        ON rondo_club_members (email);
    `);

    // Update sync_origin data values
    db.exec(`
      UPDATE rondo_club_members
      SET sync_origin = 'sync_sportlink_to_rondo_club'
      WHERE sync_origin = 'sync_sportlink_to_stadion'
    `);
    db.exec(`
      UPDATE rondo_club_members
      SET sync_origin = 'sync_rondo_club_to_sportlink'
      WHERE sync_origin = 'sync_stadion_to_sportlink'
    `);

    // 2. MIGRATE rondo_club_parents to rondo_club_parents
    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_parents (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        rondo_club_id INTEGER,
        data_json TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_synced_at TEXT,
        last_synced_hash TEXT,
        created_at TEXT NOT NULL
      )
    `);

    db.exec(`
      INSERT INTO rondo_club_parents (id, email, rondo_club_id, data_json, source_hash, last_seen_at, last_synced_at, last_synced_hash, created_at)
      SELECT id, email, stadion_id, data_json, source_hash, last_seen_at, last_synced_at, last_synced_hash, created_at
      FROM stadion_parents
    `);
    db.exec('DROP TABLE stadion_parents');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_parents_hash
        ON rondo_club_parents (source_hash, last_synced_hash);
    `);

    // 3. MIGRATE rondo_club_important_dates to rondo_club_important_dates
    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_important_dates (
        id INTEGER PRIMARY KEY,
        knvb_id TEXT NOT NULL,
        date_type TEXT NOT NULL,
        date_value TEXT NOT NULL,
        rondo_club_date_id INTEGER,
        source_hash TEXT NOT NULL,
        last_synced_hash TEXT,
        last_synced_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(knvb_id, date_type)
      )
    `);

    db.exec(`
      INSERT INTO rondo_club_important_dates (id, knvb_id, date_type, date_value, rondo_club_date_id, source_hash, last_synced_hash, last_synced_at, created_at)
      SELECT id, knvb_id, date_type, date_value, stadion_date_id, source_hash, last_synced_hash, last_synced_at, created_at
      FROM stadion_important_dates
    `);
    db.exec('DROP TABLE stadion_important_dates');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_important_dates_sync
        ON rondo_club_important_dates (source_hash, last_synced_hash);
    `);

    // 4. MIGRATE stadion_teams to rondo_club_teams
    const teamColumns = db.prepare('PRAGMA table_info(stadion_teams)').all();
    const teamColumnNames = teamColumns.map(col => col.name === 'stadion_id' ? 'stadion_id as rondo_club_id' : col.name).join(', ');
    const teamTargetNames = teamColumns.map(col => col.name === 'stadion_id' ? 'rondo_club_id' : col.name).join(', ');

    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_teams (
        id INTEGER PRIMARY KEY,
        team_name TEXT NOT NULL COLLATE NOCASE,
        sportlink_id TEXT UNIQUE,
        rondo_club_id INTEGER,
        source_hash TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_synced_at TEXT,
        last_synced_hash TEXT,
        created_at TEXT NOT NULL,
        game_activity TEXT,
        gender TEXT,
        player_count INTEGER,
        staff_count INTEGER,
        team_code TEXT
      )
    `);

    db.exec(`INSERT INTO rondo_club_teams (${teamTargetNames}) SELECT ${teamColumnNames} FROM stadion_teams`);
    db.exec('DROP TABLE stadion_teams');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_teams_hash
        ON rondo_club_teams (source_hash, last_synced_hash);
      CREATE INDEX IF NOT EXISTS idx_rondo_club_teams_name
        ON rondo_club_teams (team_name COLLATE NOCASE);
    `);

    // 5. MIGRATE rondo_club_work_history to rondo_club_work_history
    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_work_history (
        id INTEGER PRIMARY KEY,
        knvb_id TEXT NOT NULL,
        team_name TEXT NOT NULL,
        rondo_club_work_history_id INTEGER,
        is_backfill INTEGER DEFAULT 0,
        source_hash TEXT NOT NULL,
        last_synced_hash TEXT,
        last_synced_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(knvb_id, team_name)
      )
    `);

    db.exec(`
      INSERT INTO rondo_club_work_history (id, knvb_id, team_name, rondo_club_work_history_id, is_backfill, source_hash, last_synced_hash, last_synced_at, created_at)
      SELECT id, knvb_id, team_name, stadion_work_history_id, is_backfill, source_hash, last_synced_hash, last_synced_at, created_at
      FROM stadion_work_history
    `);
    db.exec('DROP TABLE stadion_work_history');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_work_history_member
        ON rondo_club_work_history (knvb_id);
    `);

    // 6. MIGRATE rondo_club_commissies to rondo_club_commissies
    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_commissies (
        id INTEGER PRIMARY KEY,
        commissie_name TEXT NOT NULL UNIQUE,
        sportlink_id TEXT UNIQUE,
        rondo_club_id INTEGER,
        source_hash TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_synced_at TEXT,
        last_synced_hash TEXT,
        created_at TEXT NOT NULL
      )
    `);

    db.exec(`
      INSERT INTO rondo_club_commissies (id, commissie_name, sportlink_id, rondo_club_id, source_hash, last_seen_at, last_synced_at, last_synced_hash, created_at)
      SELECT id, commissie_name, sportlink_id, stadion_id, source_hash, last_seen_at, last_synced_at, last_synced_hash, created_at
      FROM stadion_commissies
    `);
    db.exec('DROP TABLE stadion_commissies');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_commissies_hash
        ON rondo_club_commissies (source_hash, last_synced_hash);
      CREATE INDEX IF NOT EXISTS idx_rondo_club_commissies_name
        ON rondo_club_commissies (commissie_name);
    `);

    // 7. MIGRATE rondo_club_commissie_work_history to rondo_club_commissie_work_history
    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_commissie_work_history (
        id INTEGER PRIMARY KEY,
        knvb_id TEXT NOT NULL,
        commissie_name TEXT NOT NULL,
        role_name TEXT,
        rondo_club_work_history_id INTEGER,
        is_backfill INTEGER DEFAULT 0,
        source_hash TEXT NOT NULL,
        last_synced_hash TEXT,
        last_synced_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(knvb_id, commissie_name, role_name)
      )
    `);

    db.exec(`
      INSERT INTO rondo_club_commissie_work_history (id, knvb_id, commissie_name, role_name, rondo_club_work_history_id, is_backfill, source_hash, last_synced_hash, last_synced_at, created_at)
      SELECT id, knvb_id, commissie_name, role_name, stadion_work_history_id, is_backfill, source_hash, last_synced_hash, last_synced_at, created_at
      FROM stadion_commissie_work_history
    `);
    db.exec('DROP TABLE stadion_commissie_work_history');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_commissie_work_history_member
        ON rondo_club_commissie_work_history (knvb_id);
    `);

    // 8. MIGRATE rondo_club_change_detections to rondo_club_change_detections
    db.exec(`
      CREATE TABLE IF NOT EXISTS rondo_club_change_detections (
        id INTEGER PRIMARY KEY,
        knvb_id TEXT NOT NULL,
        field_name TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        detected_at TEXT NOT NULL,
        rondo_club_modified_gmt TEXT NOT NULL,
        detection_run_id TEXT NOT NULL,
        synced_at TEXT,
        superseded_at TEXT
      )
    `);

    db.exec(`
      INSERT INTO rondo_club_change_detections (id, knvb_id, field_name, old_value, new_value, detected_at, rondo_club_modified_gmt, detection_run_id, synced_at)
      SELECT id, knvb_id, field_name, old_value, new_value, detected_at, stadion_modified_gmt, detection_run_id, synced_at
      FROM stadion_change_detections
    `);
    db.exec('DROP TABLE stadion_change_detections');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rondo_club_change_detections_knvb
        ON rondo_club_change_detections (knvb_id);
      CREATE INDEX IF NOT EXISTS idx_rondo_club_change_detections_detected
        ON rondo_club_change_detections (detected_at);
    `);

    // 9. MIGRATE conflict_resolutions columns (table not renamed, just columns)
    // Check if old columns exist before migrating
    const conflictColumns = db.prepare('PRAGMA table_info(conflict_resolutions)').all();
    if (conflictColumns.some(col => col.name === 'stadion_value')) {
      // Create new table with updated columns
      db.exec(`
        CREATE TABLE IF NOT EXISTS conflict_resolutions_new (
          id INTEGER PRIMARY KEY,
          knvb_id TEXT NOT NULL,
          field_name TEXT NOT NULL,
          sportlink_value TEXT,
          rondo_club_value TEXT,
          sportlink_modified TEXT,
          rondo_club_modified TEXT,
          winning_system TEXT NOT NULL,
          resolution_reason TEXT NOT NULL,
          resolved_at TEXT NOT NULL
        )
      `);

      db.exec(`
        INSERT INTO conflict_resolutions_new (id, knvb_id, field_name, sportlink_value, rondo_club_value, sportlink_modified, rondo_club_modified, winning_system, resolution_reason, resolved_at)
        SELECT id, knvb_id, field_name, sportlink_value, stadion_value, sportlink_modified, stadion_modified,
               CASE winning_system
                 WHEN 'stadion' THEN 'rondo_club'
                 ELSE winning_system
               END,
               resolution_reason, resolved_at
        FROM conflict_resolutions
      `);

      db.exec('DROP TABLE conflict_resolutions');
      db.exec('ALTER TABLE conflict_resolutions_new RENAME TO conflict_resolutions');

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_conflict_resolutions_knvb
          ON conflict_resolutions (knvb_id);
        CREATE INDEX IF NOT EXISTS idx_conflict_resolutions_resolved
          ON conflict_resolutions (resolved_at);
      `);
    }
  })();

  db.pragma('foreign_keys = ON');
}

/**
 * Open database and initialize schema.
 */
function openDb(dbPath = DEFAULT_DB_PATH) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  migrateStadionToRondoClub(db);
  initDb(db);
  return db;
}

/**
 * Initialize database tables and indexes.
 */
function initDb(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rondo_club_members (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL UNIQUE,
      rondo_club_id INTEGER,
      email TEXT,
      data_json TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      last_synced_at TEXT,
      last_synced_hash TEXT,
      created_at TEXT NOT NULL,
      date_of_passing TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_members_hash
      ON rondo_club_members (source_hash, last_synced_hash);

    CREATE INDEX IF NOT EXISTS idx_rondo_club_members_email
      ON rondo_club_members (email);

    CREATE TABLE IF NOT EXISTS rondo_club_parents (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      rondo_club_id INTEGER,
      data_json TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      last_synced_at TEXT,
      last_synced_hash TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_parents_hash
      ON rondo_club_parents (source_hash, last_synced_hash);

    -- DEPRECATED (v2.3): Birthday sync now uses fields.birthdate on person. Table kept for backward compat.
    CREATE TABLE IF NOT EXISTS rondo_club_important_dates (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL,
      date_type TEXT NOT NULL,
      date_value TEXT NOT NULL,
      rondo_club_date_id INTEGER,
      source_hash TEXT NOT NULL,
      last_synced_hash TEXT,
      last_synced_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(knvb_id, date_type)
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_important_dates_sync
      ON rondo_club_important_dates (source_hash, last_synced_hash);

    CREATE TABLE IF NOT EXISTS rondo_club_teams (
      id INTEGER PRIMARY KEY,
      team_name TEXT NOT NULL COLLATE NOCASE,
      sportlink_id TEXT UNIQUE,
      rondo_club_id INTEGER,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      last_synced_at TEXT,
      last_synced_hash TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_teams_hash
      ON rondo_club_teams (source_hash, last_synced_hash);

    CREATE INDEX IF NOT EXISTS idx_rondo_club_teams_name
      ON rondo_club_teams (team_name COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS rondo_club_work_history (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL,
      team_name TEXT NOT NULL,
      rondo_club_work_history_id INTEGER,
      is_backfill INTEGER DEFAULT 0,
      source_hash TEXT NOT NULL,
      last_synced_hash TEXT,
      last_synced_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(knvb_id, team_name)
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_work_history_member
      ON rondo_club_work_history (knvb_id);

    CREATE TABLE IF NOT EXISTS sportlink_team_members (
      id INTEGER PRIMARY KEY,
      sportlink_team_id TEXT NOT NULL,
      sportlink_person_id TEXT NOT NULL,
      role_description TEXT,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(sportlink_team_id, sportlink_person_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sportlink_team_members_person
      ON sportlink_team_members (sportlink_person_id);

    CREATE INDEX IF NOT EXISTS idx_sportlink_team_members_team
      ON sportlink_team_members (sportlink_team_id);

    CREATE TABLE IF NOT EXISTS rondo_club_commissies (
      id INTEGER PRIMARY KEY,
      commissie_name TEXT NOT NULL UNIQUE,
      sportlink_id TEXT UNIQUE,
      rondo_club_id INTEGER,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      last_synced_at TEXT,
      last_synced_hash TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_commissies_hash
      ON rondo_club_commissies (source_hash, last_synced_hash);

    CREATE INDEX IF NOT EXISTS idx_rondo_club_commissies_name
      ON rondo_club_commissies (commissie_name);

    CREATE TABLE IF NOT EXISTS sportlink_member_functions (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL,
      function_description TEXT NOT NULL,
      relation_start TEXT,
      relation_end TEXT,
      is_active INTEGER DEFAULT 1,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(knvb_id, function_description)
    );

    CREATE INDEX IF NOT EXISTS idx_sportlink_member_functions_knvb
      ON sportlink_member_functions (knvb_id);

    CREATE TABLE IF NOT EXISTS sportlink_member_committees (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL,
      committee_name TEXT NOT NULL,
      sportlink_committee_id TEXT,
      role_name TEXT,
      relation_start TEXT,
      relation_end TEXT,
      is_active INTEGER DEFAULT 1,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(knvb_id, committee_name)
    );

    CREATE INDEX IF NOT EXISTS idx_sportlink_member_committees_knvb
      ON sportlink_member_committees (knvb_id);

    CREATE TABLE IF NOT EXISTS rondo_club_commissie_work_history (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL,
      commissie_name TEXT NOT NULL,
      role_name TEXT,
      rondo_club_work_history_id INTEGER,
      is_backfill INTEGER DEFAULT 0,
      source_hash TEXT NOT NULL,
      last_synced_hash TEXT,
      last_synced_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(knvb_id, commissie_name, role_name)
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_commissie_work_history_member
      ON rondo_club_commissie_work_history (knvb_id);

    CREATE TABLE IF NOT EXISTS sportlink_member_free_fields (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL UNIQUE,
      freescout_id INTEGER,
      vog_datum TEXT,
      remark1 TEXT,
      remark2 TEXT,
      remark3 TEXT,
      remark4 TEXT,
      remark5 TEXT,
      remark6 TEXT,
      remark7 TEXT,
      remark8 TEXT,
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sportlink_member_free_fields_knvb
      ON sportlink_member_free_fields (knvb_id);

    CREATE TABLE IF NOT EXISTS sportlink_member_invoice_data (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL UNIQUE,
      -- Invoice Address
      invoice_street TEXT,
      invoice_house_number TEXT,
      invoice_house_number_addition TEXT,
      invoice_postal_code TEXT,
      invoice_city TEXT,
      invoice_country TEXT,
      invoice_address_is_default INTEGER DEFAULT 1,
      -- Invoice Contact
      invoice_last_name TEXT,
      invoice_infix TEXT,
      invoice_initials TEXT,
      invoice_email TEXT,
      invoice_external_code TEXT,
      -- Metadata
      source_hash TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sportlink_member_invoice_data_knvb
      ON sportlink_member_invoice_data (knvb_id);
  `);

  // Add photo state tracking columns if they don't exist
  const memberColumns = db.prepare('PRAGMA table_info(rondo_club_members)').all();

  // Source-owned death date survives the former-member data_json sentinel so
  // corrections in Sportlink can be reconciled without rewriting the profile.
  if (!memberColumns.some(col => col.name === 'date_of_passing')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN date_of_passing TEXT');
  }

  if (!memberColumns.some(col => col.name === 'person_image_date')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN person_image_date TEXT');
  }

  if (!memberColumns.some(col => col.name === 'photo_state')) {
    db.exec(`ALTER TABLE rondo_club_members ADD COLUMN photo_state TEXT DEFAULT 'no_photo' CHECK(photo_state IN ('no_photo', 'pending_download', 'downloaded', 'pending_upload', 'synced', 'pending_delete'))`);
  }

  // Migration: expand photo_state CHECK constraint to allow 'error' state for permanent download failures
  // SQLite CHECK constraints can't be altered, so check the schema text directly
  const currentSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rondo_club_members'").get()?.sql || '';
  const needsPhotoStateRebuild = currentSchema.includes('photo_state') && !currentSchema.includes("'error'");

  if (needsPhotoStateRebuild) {
    // Rebuild table with expanded CHECK constraint
    const newSql = currentSchema.replace(
      /CHECK\(photo_state IN \([^)]+\)\)/,
      "CHECK(photo_state IN ('no_photo', 'pending_download', 'downloaded', 'pending_upload', 'synced', 'pending_delete', 'error'))"
    ).replace('rondo_club_members', 'rondo_club_members_new');

    // Get all index definitions
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='rondo_club_members' AND sql IS NOT NULL").all();

    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      db.exec(newSql);
      db.exec('INSERT INTO rondo_club_members_new SELECT * FROM rondo_club_members');
      db.exec('DROP TABLE rondo_club_members');
      db.exec('ALTER TABLE rondo_club_members_new RENAME TO rondo_club_members');
      // Recreate indexes
      for (const idx of indexes) {
        db.exec(idx.sql);
      }
    })();
    db.pragma('foreign_keys = ON');
  }

  if (!memberColumns.some(col => col.name === 'photo_state_updated_at')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN photo_state_updated_at TEXT');
  }

  // Add photo URL columns if they don't exist (Phase 19 migration)
  if (!memberColumns.some(col => col.name === 'photo_url')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN photo_url TEXT');
  }

  if (!memberColumns.some(col => col.name === 'photo_date')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN photo_date TEXT');
  }

  // Add bidirectional timestamp columns for conflict detection (Phase 20)
  // These track when each syncable field was last modified in each system
  // NULL means "modified before tracking started"

  // email timestamps
  if (!memberColumns.some(col => col.name === 'email_rondo_club_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN email_rondo_club_modified TEXT');
  }
  if (!memberColumns.some(col => col.name === 'email_sportlink_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN email_sportlink_modified TEXT');
  }

  // email2 timestamps
  if (!memberColumns.some(col => col.name === 'email2_rondo_club_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN email2_rondo_club_modified TEXT');
  }
  if (!memberColumns.some(col => col.name === 'email2_sportlink_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN email2_sportlink_modified TEXT');
  }

  // mobile timestamps
  if (!memberColumns.some(col => col.name === 'mobile_rondo_club_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN mobile_rondo_club_modified TEXT');
  }
  if (!memberColumns.some(col => col.name === 'mobile_sportlink_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN mobile_sportlink_modified TEXT');
  }

  // phone timestamps
  if (!memberColumns.some(col => col.name === 'phone_rondo_club_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN phone_rondo_club_modified TEXT');
  }
  if (!memberColumns.some(col => col.name === 'phone_sportlink_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN phone_sportlink_modified TEXT');
  }

  // datum_vog timestamps
  if (!memberColumns.some(col => col.name === 'datum_vog_rondo_club_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN datum_vog_rondo_club_modified TEXT');
  }
  if (!memberColumns.some(col => col.name === 'datum_vog_sportlink_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN datum_vog_sportlink_modified TEXT');
  }

  // freescout_id timestamps
  if (!memberColumns.some(col => col.name === 'freescout_id_rondo_club_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN freescout_id_rondo_club_modified TEXT');
  }
  if (!memberColumns.some(col => col.name === 'freescout_id_sportlink_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN freescout_id_sportlink_modified TEXT');
  }

  // financiele_blokkade timestamps
  if (!memberColumns.some(col => col.name === 'financiele_blokkade_rondo_club_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN financiele_blokkade_rondo_club_modified TEXT');
  }
  if (!memberColumns.some(col => col.name === 'financiele_blokkade_sportlink_modified')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN financiele_blokkade_sportlink_modified TEXT');
  }

  // Address field timestamp columns for reverse sync
  const addressFields = ['street_name', 'house_number', 'house_number_addition', 'postal_code', 'city', 'country_code'];
  for (const field of addressFields) {
    if (!memberColumns.some(col => col.name === `${field}_rondo_club_modified`)) {
      db.exec(`ALTER TABLE rondo_club_members ADD COLUMN ${field}_rondo_club_modified TEXT`);
    }
    if (!memberColumns.some(col => col.name === `${field}_sportlink_modified`)) {
      db.exec(`ALTER TABLE rondo_club_members ADD COLUMN ${field}_sportlink_modified TEXT`);
    }
  }

  // Phase 211 migration: rename contact tracking columns to match fixed canonical field names
  // email -> email_1, email2 -> email_2, mobile -> mobile_1, phone -> telephone_1
  // Add new mobile_2 and telephone_2 columns
  migrateContactTrackingColumns(db, memberColumns);

  // sync_origin tracks last edit source (user_edit, sync_sportlink_to_rondo_club, sync_rondo_club_to_sportlink)
  if (!memberColumns.some(col => col.name === 'sync_origin')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN sync_origin TEXT');
  }

  // tracked_fields_hash for change detection (Phase 22)
  if (!memberColumns.some(col => col.name === 'tracked_fields_hash')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN tracked_fields_hash TEXT');
  }

  // huidig_vrijwilliger status from Rondo Club (Quick 016)
  if (!memberColumns.some(col => col.name === 'huidig_vrijwilliger')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN huidig_vrijwilliger INTEGER DEFAULT 0');
  }

  // last_player_history_team_signature: SHA1 of the member's
  // sportlink_team_members rows at the time of the last successful
  // player-history sync for this member. The player-history pipeline
  // compares the current signature to this and skips the Sportlink
  // fetch entirely when nothing has changed. NULL = never processed.
  if (!memberColumns.some(col => col.name === 'last_player_history_team_signature')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN last_player_history_team_signature TEXT');
  }

  // player_history_skip_reason: when set, the player-history pipeline
  // skips this member entirely (no Sportlink fetch, no signature update)
  // and surfaces the count in the run summary. Used to quarantine
  // members whose Sportlink /member-details/{id}/memberships endpoint is
  // broken on Sportlink's side — e.g. PKWR41Q (Nic Stenssen), where
  // every player-history run since 2026-03-02 timed out on a hung SPA.
  // Manage via tools/player-history-quarantine.js.
  if (!memberColumns.some(col => col.name === 'player_history_skip_reason')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN player_history_skip_reason TEXT');
  }

  // conflict_resolutions audit table (Phase 21)
  db.exec(`
    CREATE TABLE IF NOT EXISTS conflict_resolutions (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL,
      field_name TEXT NOT NULL,
      sportlink_value TEXT,
      rondo_club_value TEXT,
      sportlink_modified TEXT,
      rondo_club_modified TEXT,
      winning_system TEXT NOT NULL,
      resolution_reason TEXT NOT NULL,
      resolved_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conflict_resolutions_knvb
      ON conflict_resolutions (knvb_id);

    CREATE INDEX IF NOT EXISTS idx_conflict_resolutions_resolved
      ON conflict_resolutions (resolved_at);
  `);

  // rondo_club_change_detections audit table (Phase 22)
  db.exec(`
    CREATE TABLE IF NOT EXISTS rondo_club_change_detections (
      id INTEGER PRIMARY KEY,
      knvb_id TEXT NOT NULL,
      field_name TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      detected_at TEXT NOT NULL,
      rondo_club_modified_gmt TEXT NOT NULL,
      detection_run_id TEXT NOT NULL,
      synced_at TEXT,
      superseded_at TEXT,
      next_attempt_at TEXT,
      last_error TEXT,
      action_required_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_rondo_club_change_detections_knvb
      ON rondo_club_change_detections (knvb_id);

    CREATE INDEX IF NOT EXISTS idx_rondo_club_change_detections_detected
      ON rondo_club_change_detections (detected_at);
  `);

  // reverse_sync_state singleton table (Phase 22)
  db.exec(`
    CREATE TABLE IF NOT EXISTS reverse_sync_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_detection_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS free_field_mappings (
      source_field TEXT PRIMARY KEY,
      target_field TEXT,
      target_scope TEXT NOT NULL DEFAULT 'fields',
      value_type TEXT NOT NULL DEFAULT 'string',
      updated_at TEXT NOT NULL,
      CHECK (source_field IN ('Remarks1','Remarks2','Remarks3','Remarks4','Remarks5','Remarks6','Remarks7','Remarks8')),
      CHECK (target_scope IN ('fields','meta')),
      CHECK (value_type IN ('string','number','date','boolean'))
    );
  `);

  // Keep retired member identities even after WordPress purges their old posts.
  if (!db.prepare('PRAGMA table_info(rondo_club_members)').all().some(col => col.name === 'retired_into_knvb_id')) {
    db.exec('ALTER TABLE rondo_club_members ADD COLUMN retired_into_knvb_id TEXT');
  }

  // Add synced_at column for reverse sync tracking (Phase 23)
  const changeDetectionColumns = db.prepare('PRAGMA table_info(rondo_club_change_detections)').all();
  if (!changeDetectionColumns.some(col => col.name === 'synced_at')) {
    db.exec('ALTER TABLE rondo_club_change_detections ADD COLUMN synced_at TEXT');
  }
  if (!changeDetectionColumns.some(col => col.name === 'superseded_at')) {
    db.exec('ALTER TABLE rondo_club_change_detections ADD COLUMN superseded_at TEXT');
  }
  if (!changeDetectionColumns.some(col => col.name === 'next_attempt_at')) {
    db.exec('ALTER TABLE rondo_club_change_detections ADD COLUMN next_attempt_at TEXT');
  }
  if (!changeDetectionColumns.some(col => col.name === 'last_error')) {
    db.exec('ALTER TABLE rondo_club_change_detections ADD COLUMN last_error TEXT');
  }
  if (!changeDetectionColumns.some(col => col.name === 'action_required_at')) {
    db.exec('ALTER TABLE rondo_club_change_detections ADD COLUMN action_required_at TEXT');
  }

  // Add MemberHeader columns to sportlink_member_free_fields if they don't exist
  const freeFieldColumns = db.prepare('PRAGMA table_info(sportlink_member_free_fields)').all();

  if (!freeFieldColumns.some(col => col.name === 'has_financial_block')) {
    db.exec('ALTER TABLE sportlink_member_free_fields ADD COLUMN has_financial_block INTEGER DEFAULT 0');
  }

  if (!freeFieldColumns.some(col => col.name === 'photo_url')) {
    db.exec('ALTER TABLE sportlink_member_free_fields ADD COLUMN photo_url TEXT');
  }

  if (!freeFieldColumns.some(col => col.name === 'photo_date')) {
    db.exec('ALTER TABLE sportlink_member_free_fields ADD COLUMN photo_date TEXT');
  }

  // Add Remarks1..Remarks8 columns from MemberFreeFields API if they don't exist
  for (let i = 1; i <= 8; i++) {
    const columnName = `remark${i}`;
    if (!freeFieldColumns.some(col => col.name === columnName)) {
      db.exec(`ALTER TABLE sportlink_member_free_fields ADD COLUMN ${columnName} TEXT`);
    }
  }

  // Seed default free-field mappings (idempotent)
  const mappingColumns = db.prepare('PRAGMA table_info(free_field_mappings)').all();
  if (!mappingColumns.some(col => col.name === 'target_scope')) {
    db.exec("ALTER TABLE free_field_mappings ADD COLUMN target_scope TEXT NOT NULL DEFAULT 'fields'");
  }

  // Migrate the persisted REST namespace and rebuild the SQLite CHECK
  // constraint. Definitions and values are preserved byte-for-byte.
  const mappingTable = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'free_field_mappings'").get();
  if (mappingTable?.sql && !mappingTable.sql.includes("'fields'")) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE free_field_mappings RENAME TO free_field_mappings_legacy;
        CREATE TABLE free_field_mappings (
          source_field TEXT PRIMARY KEY,
          target_field TEXT,
          target_scope TEXT NOT NULL DEFAULT 'fields',
          value_type TEXT NOT NULL DEFAULT 'string',
          updated_at TEXT NOT NULL,
          CHECK (source_field IN ('Remarks1','Remarks2','Remarks3','Remarks4','Remarks5','Remarks6','Remarks7','Remarks8')),
          CHECK (target_scope IN ('fields','meta')),
          CHECK (value_type IN ('string','number','date','boolean'))
        );
        INSERT INTO free_field_mappings (source_field, target_field, target_scope, value_type, updated_at)
        SELECT source_field,
               CASE
                 WHEN target_scope = 'meta' OR target_field IS NULL THEN target_field
                 ELSE REPLACE(target_field, '-', '_')
               END,
               CASE WHEN target_scope = 'meta' THEN 'meta' ELSE 'fields' END,
               value_type, updated_at
        FROM free_field_mappings_legacy;
        DROP TABLE free_field_mappings_legacy;
      `);
    })();
  }

  const now = new Date().toISOString();
  const seedMappings = db.prepare(`
    INSERT OR IGNORE INTO free_field_mappings (source_field, target_field, target_scope, value_type, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const source of FREE_FIELD_SOURCES) {
    let target = null;
    let scope = 'fields';
    let type = 'string';
    if (source === 'Remarks3') {
      target = 'freescout_id';
      type = 'number';
    } else if (source === 'Remarks8') {
      target = 'datum_vog';
      type = 'date';
    }
    seedMappings.run(source, target, scope, type, now);
  }

  // Cached forward-sync payloads are also consumed by reverse sync and
  // maintenance tools. Move the retired envelope and field names in place
  // without touching source/last-synced hashes, so deployment itself does not
  // schedule a mass forward sync before the coordinated Club cutover.
  migrateLegacyCachedFieldPayloads(db);

  // Add Sportlink metadata columns to rondo_club_teams if they don't exist
  const teamColumns = db.prepare('PRAGMA table_info(rondo_club_teams)').all();

  if (!teamColumns.some(col => col.name === 'sportlink_id')) {
    db.exec('ALTER TABLE rondo_club_teams ADD COLUMN sportlink_id TEXT');
  }

  if (!teamColumns.some(col => col.name === 'game_activity')) {
    db.exec('ALTER TABLE rondo_club_teams ADD COLUMN game_activity TEXT');
  }

  if (!teamColumns.some(col => col.name === 'gender')) {
    db.exec('ALTER TABLE rondo_club_teams ADD COLUMN gender TEXT');
  }

  if (!teamColumns.some(col => col.name === 'player_count')) {
    db.exec('ALTER TABLE rondo_club_teams ADD COLUMN player_count INTEGER');
  }

  if (!teamColumns.some(col => col.name === 'staff_count')) {
    db.exec('ALTER TABLE rondo_club_teams ADD COLUMN staff_count INTEGER');
  }

  if (!teamColumns.some(col => col.name === 'team_code')) {
    db.exec('ALTER TABLE rondo_club_teams ADD COLUMN team_code TEXT');
  }

  if (!teamColumns.some(col => col.name === 'name_variants')) {
    db.exec('ALTER TABLE rondo_club_teams ADD COLUMN name_variants TEXT');
  }

  // Migration: Check if we need to migrate from team_name UNIQUE to sportlink_id UNIQUE
  // This is needed because old schema had UNIQUE on team_name which causes issues with team renames
  const teamIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='rondo_club_teams'").all();
  const hasTeamNameUnique = teamIndexes.some(idx => idx.sql && idx.sql.includes('team_name') && idx.sql.toLowerCase().includes('unique'));

  // Also check for inline UNIQUE constraint on team_name by looking at table definition
  // Must specifically check for "team_name TEXT ... UNIQUE" pattern, not just any UNIQUE in the table
  const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rondo_club_teams'").get();
  const hasInlineTeamNameUnique = tableInfo?.sql && /team_name\s+TEXT[^,]*UNIQUE/i.test(tableInfo.sql);

  // If team_name has UNIQUE constraint (inline or index), migrate the table
  if (hasInlineTeamNameUnique) {
    db.exec(`
      -- Create new table with correct schema
      CREATE TABLE IF NOT EXISTS rondo_club_teams_new (
        id INTEGER PRIMARY KEY,
        team_name TEXT NOT NULL COLLATE NOCASE,
        sportlink_id TEXT UNIQUE,
        team_code TEXT,
        rondo_club_id INTEGER,
        source_hash TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_synced_at TEXT,
        last_synced_hash TEXT,
        created_at TEXT NOT NULL,
        game_activity TEXT,
        gender TEXT,
        player_count INTEGER,
        staff_count INTEGER,
        name_variants TEXT
      );

      -- Copy data from old table
      INSERT INTO rondo_club_teams_new (
        id, team_name, sportlink_id, team_code, rondo_club_id, source_hash,
        last_seen_at, last_synced_at, last_synced_hash, created_at,
        game_activity, gender, player_count, staff_count, name_variants
      )
      SELECT
        id, team_name, sportlink_id, team_code, rondo_club_id, source_hash,
        last_seen_at, last_synced_at, last_synced_hash, created_at,
        game_activity, gender, player_count, staff_count, name_variants
      FROM rondo_club_teams;

      -- Drop old table
      DROP TABLE rondo_club_teams;

      -- Rename new table
      ALTER TABLE rondo_club_teams_new RENAME TO rondo_club_teams;

      -- Recreate indexes
      CREATE INDEX IF NOT EXISTS idx_rondo_club_teams_hash
        ON rondo_club_teams (source_hash, last_synced_hash);

      CREATE INDEX IF NOT EXISTS idx_rondo_club_teams_name
        ON rondo_club_teams (team_name COLLATE NOCASE);
    `);
  }

  // Remove deprecated member_type column (v20.0 Phase 154)
  const teamMemberColumns = db.prepare('PRAGMA table_info(sportlink_team_members)').all();
  if (teamMemberColumns.some(col => col.name === 'member_type')) {
    db.exec('ALTER TABLE sportlink_team_members DROP COLUMN member_type');
  }
}

/**
 * Insert or update member records in bulk.
 * Each member: { knvb_id, email, data, person_image_date }
 * Photo change detection uses only person_image_date (stable, changes only when photo changes).
 * Returns the normalized tracking rows, including the computed source hash.
 */
function upsertMembers(db, members) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_members (
      knvb_id,
      email,
      data_json,
      source_hash,
      last_seen_at,
      created_at,
      person_image_date,
      photo_state,
      photo_state_updated_at
    )
    VALUES (
      @knvb_id,
      @email,
      @data_json,
      @source_hash,
      @last_seen_at,
      @created_at,
      @person_image_date,
      CASE
        WHEN @person_image_date IS NOT NULL THEN 'pending_download'
        ELSE 'no_photo'
      END,
      @photo_state_updated_at
    )
    ON CONFLICT(knvb_id) DO UPDATE SET
      email = excluded.email,
      data_json = excluded.data_json,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at,
      person_image_date = excluded.person_image_date,
      photo_state = CASE
        -- Photo added or changed (person_image_date differs)
        WHEN excluded.person_image_date IS NOT NULL
             AND (rondo_club_members.person_image_date IS NULL
                  OR excluded.person_image_date != rondo_club_members.person_image_date)
          THEN 'pending_download'
        -- Photo removed (person_image_date went null)
        WHEN excluded.person_image_date IS NULL
             AND rondo_club_members.person_image_date IS NOT NULL
             AND rondo_club_members.photo_state IN ('synced', 'pending_upload', 'downloaded', 'pending_download', 'error')
          THEN 'pending_delete'
        -- No change: keep current state
        ELSE rondo_club_members.photo_state
      END,
      photo_state_updated_at = CASE
        WHEN excluded.person_image_date IS NOT NULL
             AND (rondo_club_members.person_image_date IS NULL
                  OR excluded.person_image_date != rondo_club_members.person_image_date)
          THEN excluded.photo_state_updated_at
        WHEN excluded.person_image_date IS NULL
             AND rondo_club_members.person_image_date IS NOT NULL
          THEN excluded.photo_state_updated_at
        ELSE rondo_club_members.photo_state_updated_at
      END
    WHERE rondo_club_members.retired_into_knvb_id IS NULL
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = members.map((member) => {
    const data = member.data || {};
    return {
      knvb_id: member.knvb_id,
      email: member.email || null,
      data_json: stableStringify(data),
      source_hash: computeSourceHash(member.knvb_id, data),
      last_seen_at: now,
      created_at: now,
      person_image_date: member.person_image_date || null,
      photo_state_updated_at: now
    };
  });

  insertMany(rows);
  return rows;
}

/**
 * Reuse a standalone parent's Rondo Club post when that person becomes a
 * Sportlink member. Matching requires the same email and normalized full name,
 * and rejects known children or posts already owned by another member.
 *
 * @param {Object} db - SQLite database connection
 * @param {Array<string>} knvbIds - Current members eligible for transition
 * @returns {{adopted: Array<Object>, ambiguous: Array<Object>}}
 */
function adoptParentMappingsForMembers(db, knvbIds) {
  const currentKnvbIds = new Set((knvbIds || []).map(String).filter(Boolean));
  if (currentKnvbIds.size === 0) return { adopted: [], ambiguous: [] };

  const mappedMemberIds = new Set(
    db.prepare(`
      SELECT DISTINCT rondo_club_id
      FROM rondo_club_members
      WHERE rondo_club_id IS NOT NULL
    `).all().map(row => Number(row.rondo_club_id))
  );

  const members = db.prepare(`
    SELECT knvb_id, email, data_json
    FROM rondo_club_members
    WHERE rondo_club_id IS NULL
      AND data_json != '{}'
  `).all()
    .filter(row => currentKnvbIds.has(String(row.knvb_id)))
    .map(row => ({
      knvb_id: row.knvb_id,
      email: row.email,
      data: JSON.parse(row.data_json)
    }));

  const parentsByEmail = new Map();
  for (const row of db.prepare(`
    SELECT email, rondo_club_id, data_json
    FROM rondo_club_parents
    WHERE rondo_club_id IS NOT NULL
  `).all()) {
    const document = JSON.parse(row.data_json);
    const parent = {
      email: row.email,
      rondo_club_id: row.rondo_club_id,
      data: document.data || document,
      childKnvbIds: document.childKnvbIds || []
    };
    const email = String(row.email || '').trim().toLowerCase();
    if (!parentsByEmail.has(email)) parentsByEmail.set(email, []);
    parentsByEmail.get(email).push(parent);
  }

  const provisional = [];
  for (const member of members) {
    const email = String(member.email || '').trim().toLowerCase();
    const candidates = (parentsByEmail.get(email) || [])
      .filter(parent => isSafeParentToMemberTransition(member, parent, mappedMemberIds));
    if (candidates.length === 1) {
      provisional.push({ member, parent: candidates[0] });
    }
  }

  const candidateCounts = new Map();
  for (const match of provisional) {
    const parentId = Number(match.parent.rondo_club_id);
    candidateCounts.set(parentId, (candidateCounts.get(parentId) || 0) + 1);
  }

  const adopted = [];
  const ambiguous = [];
  const update = db.prepare(`
    UPDATE rondo_club_members
    SET rondo_club_id = ?
    WHERE knvb_id = ?
      AND rondo_club_id IS NULL
  `);

  db.transaction(() => {
    for (const match of provisional) {
      const parentId = Number(match.parent.rondo_club_id);
      const result = {
        knvb_id: match.member.knvb_id,
        email: match.member.email,
        rondo_club_id: parentId
      };

      if (candidateCounts.get(parentId) !== 1) {
        ambiguous.push(result);
        continue;
      }

      if (update.run(parentId, match.member.knvb_id).changes === 1) {
        adopted.push(result);
        mappedMemberIds.add(parentId);
      }
    }
  })();

  return { adopted, ambiguous };
}

/**
 * Get members needing sync (source_hash != last_synced_hash).
 * If force=true, return all members regardless of sync state.
 *
 * Excludes rows with `data_json = '{}'` — that's the sentinel
 * markFormerMembers writes after marking a member as former, and there's
 * nothing meaningful to PUT for them. Without this filter the rondo-club-sync
 * step re-runs syncPerson on every former-member row forever (hash mismatch
 * never clears because markFormerMembers doesn't update last_synced_hash).
 * On 2026-05-28 that produced 1,477 doomed PUTs and a 2h12m sync.
 *
 * Returns: [{ knvb_id, email, data, source_hash, rondo_club_id }]
 */
function getMembersNeedingSync(db, force = false) {
  const stmt = force
    ? db.prepare(`
      SELECT knvb_id, email, data_json, source_hash, rondo_club_id
      FROM rondo_club_members
      WHERE data_json != '{}'
      ORDER BY knvb_id ASC
    `)
    : db.prepare(`
      SELECT knvb_id, email, data_json, source_hash, rondo_club_id
      FROM rondo_club_members
      WHERE (last_synced_hash IS NULL OR last_synced_hash != source_hash)
        AND data_json != '{}'
      ORDER BY knvb_id ASC
    `);

  return stmt.all().map((row) => ({
    knvb_id: row.knvb_id,
    email: row.email,
    data: JSON.parse(row.data_json),
    source_hash: row.source_hash,
    rondo_club_id: row.rondo_club_id
  }));
}

/**
 * Compute a stable signature for the member's current team-membership rows
 * in sportlink_team_members. Used by the player-history pipeline to skip the
 * Sportlink Playwright fetch when a member's team data hasn't changed since
 * the last successful run. Historical Sportlink data is immutable, so when
 * current team-relations are unchanged the historical view is too.
 *
 * Returns the version prefix only for members with no rows — distinct from the
 * stored NULL ("never processed") so once a memberless run is recorded we
 * don't keep re-fetching them.
 *
 * @param {Object} db - Database connection
 * @param {string} knvbId
 * @returns {string} versioned SHA1 of sorted "team_id|role|hash" tuples
 */
function computeMemberTeamSignature(db, knvbId) {
  const rows = db.prepare(`
    SELECT sportlink_team_id, role_description, source_hash
    FROM sportlink_team_members
    WHERE sportlink_person_id = ?
    ORDER BY sportlink_team_id, role_description
  `).all(knvbId);
  if (rows.length === 0) return 'v2:';
  const payload = rows.map(r => `${r.sportlink_team_id}|${r.role_description || ''}|${r.source_hash}`).join('\n');
  // v2 invalidates the signatures written by the old append-only player-history
  // merge. That makes every member pass through the reconciler once, repairing
  // current rows that should have been ended after an assignment disappeared.
  return `v2:${require('crypto').createHash('sha1').update(payload).digest('hex')}`;
}

/**
 * Update the stored player-history team signature for a member.
 * Called after each successful per-member processing in the player-history
 * pipeline. NULL value resets the marker (forces full re-fetch next time).
 *
 * @param {Object} db
 * @param {string} knvbId
 * @param {string|null} signature
 */
function updateMemberPlayerHistorySignature(db, knvbId, signature) {
  db.prepare(`
    UPDATE rondo_club_members
    SET last_player_history_team_signature = ?
    WHERE knvb_id = ?
  `).run(signature, knvbId);
}

/**
 * Update sync state after successful sync to Rondo Club.
 * Stores WordPress post ID for future updates/deletes.
 */
function updateSyncState(db, knvbId, sourceHash, rondoClubId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_members
    SET last_synced_at = ?, last_synced_hash = ?, rondo_club_id = ?
    WHERE knvb_id = ?
  `);
  stmt.run(now, sourceHash, rondoClubId || null, knvbId);
}

/**
 * Delete member from tracking table.
 */
function deleteMember(db, knvbId) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_members
    WHERE knvb_id = ? AND retired_into_knvb_id IS NULL
  `);
  stmt.run(knvbId);
}

/** Preserve a retired identity beyond WordPress trash cleanup and future imports. */
function retireMemberIdentity(db, knvbId, survivingKnvbId) {
  if (!knvbId || !survivingKnvbId || knvbId === survivingKnvbId) {
    throw new Error('Retired and surviving KNVB IDs must be distinct');
  }
  db.prepare(`UPDATE rondo_club_members SET retired_into_knvb_id = ?, data_json = '{}'
    WHERE knvb_id = ?`).run(survivingKnvbId, knvbId);
}

/**
 * Find tracked members not in provided list (for delete detection).
 * Returns members that exist in DB but not in knvbIds array.
 */
function getMembersNotInList(db, knvbIds) {
  if (!knvbIds || knvbIds.length === 0) {
    // All tracked members are "not in list" if list is empty
    const stmt = db.prepare(`
      SELECT knvb_id, email, rondo_club_id, data_json
      FROM rondo_club_members
      WHERE data_json != '{}'
      ORDER BY knvb_id ASC
    `);
    return stmt.all();
  }

  const placeholders = knvbIds.map(() => '?').join(', ');
  const stmt = db.prepare(`
    SELECT knvb_id, email, rondo_club_id, data_json
    FROM rondo_club_members
    WHERE knvb_id NOT IN (${placeholders})
      AND data_json != '{}'
    ORDER BY knvb_id ASC
  `);

  return stmt.all(...knvbIds);
}

/**
 * Get ALL tracked members with their KNVB ID and Rondo Club ID.
 * Used for building parent-child relationship mappings.
 * Returns all members in rondo_club_members table, not just those needing sync.
 */
function getAllTrackedMembers(db) {
  const stmt = db.prepare(`
    SELECT knvb_id, rondo_club_id, last_player_history_team_signature, player_history_skip_reason
    FROM rondo_club_members
    WHERE knvb_id IS NOT NULL AND rondo_club_id IS NOT NULL
  `);
  return stmt.all();
}

/**
 * Select source identities that can still supply player history.
 * Empty payloads and retired identities remain tracked for recovery, but must
 * not be scraped or attributed to a surviving person with another KNVB ID.
 */
function getPlayerHistoryMembers(db) {
  return db.prepare(`
    SELECT knvb_id, rondo_club_id, last_player_history_team_signature, player_history_skip_reason
    FROM rondo_club_members
    WHERE knvb_id IS NOT NULL AND rondo_club_id IS NOT NULL
      AND data_json != '{}'
      AND retired_into_knvb_id IS NULL
  `).all();
}

/** Retired identities remain tracked for recovery, but cannot supply parent links or slots. */
function getParentSyncMembers(db) {
  return db.prepare(`
    SELECT knvb_id, rondo_club_id
    FROM rondo_club_members
    WHERE knvb_id IS NOT NULL AND rondo_club_id IS NOT NULL
      AND retired_into_knvb_id IS NULL
  `).all();
}

/**
 * Get tracked Rondo IDs and the last reconciled Sportlink death date.
 * @returns {Array<{knvb_id: string, rondo_club_id: number, date_of_passing: string|null}>}
 */
function getTrackedDeathStates(db) {
  return db.prepare(`
    SELECT knvb_id, rondo_club_id, date_of_passing
    FROM rondo_club_members
    WHERE knvb_id IS NOT NULL AND rondo_club_id IS NOT NULL
    ORDER BY knvb_id ASC
  `).all();
}

/** Record a successfully verified Rondo Club death-date reconciliation. */
function updateTrackedDeathState(db, knvbId, dateOfPassing) {
  db.prepare(`
    UPDATE rondo_club_members
    SET date_of_passing = ?
    WHERE knvb_id = ?
  `).run(dateOfPassing || null, knvbId);
}

/**
 * Return Rondo person IDs owned by a Sportlink member row. Parent cleanup must
 * never delete either an active member or a former member's historical profile.
 *
 * @param {Object} db - SQLite database connection
 * @returns {Set<number>}
 */
function getMemberOwnedPersonIds(db) {
  const rows = db.prepare(`
    SELECT DISTINCT rondo_club_id
    FROM rondo_club_members
    WHERE rondo_club_id IS NOT NULL
  `).all();

  return new Set(rows.map(row => Number(row.rondo_club_id)).filter(Number.isInteger));
}

/**
 * Mark a member as quarantined from the player-history sync. The pipeline
 * will skip them entirely until cleared via clearPlayerHistorySkip.
 * Use when Sportlink's /member-details/{id}/memberships endpoint is broken
 * for a specific member and we don't want every player-history run to
 * waste time + emit an error on them.
 *
 * @param {Object} db
 * @param {string} knvbId
 * @param {string} reason — human-readable; shown in `list`
 * @returns {number} rows updated (0 if the knvb_id isn't tracked)
 */
function setPlayerHistorySkip(db, knvbId, reason) {
  if (!reason || !String(reason).trim()) {
    throw new Error('A non-empty reason is required when quarantining a member.');
  }
  const info = db.prepare(`
    UPDATE rondo_club_members
    SET player_history_skip_reason = ?
    WHERE knvb_id = ?
  `).run(String(reason).trim(), knvbId);
  return info.changes;
}

/**
 * Lift the quarantine — the next player-history run will fetch this
 * member from Sportlink as normal.
 *
 * @param {Object} db
 * @param {string} knvbId
 * @returns {number} rows updated (0 if not quarantined)
 */
function clearPlayerHistorySkip(db, knvbId) {
  const info = db.prepare(`
    UPDATE rondo_club_members
    SET player_history_skip_reason = NULL
    WHERE knvb_id = ? AND player_history_skip_reason IS NOT NULL
  `).run(knvbId);
  return info.changes;
}

/**
 * List currently-quarantined members.
 * Returns: [{ knvb_id, rondo_club_id, player_history_skip_reason }]
 */
function listPlayerHistorySkipped(db) {
  return db.prepare(`
    SELECT knvb_id, rondo_club_id, player_history_skip_reason
    FROM rondo_club_members
    WHERE player_history_skip_reason IS NOT NULL
    ORDER BY knvb_id ASC
  `).all();
}

/**
 * Get only ACTIVE tracked members (excludes former members).
 * Former members have empty data_json ('{}') because they were imported
 * from the inactive member list without full Sportlink data.
 * Used by pipelines that only need to process active members (e.g. functions).
 */
function getActiveTrackedMembers(db) {
  const stmt = db.prepare(`
    SELECT knvb_id, rondo_club_id
    FROM rondo_club_members
    WHERE knvb_id IS NOT NULL AND rondo_club_id IS NOT NULL
      AND data_json != '{}'
  `);
  return stmt.all();
}

/**
 * Compute SHA-256 hash of parent data for change detection.
 * Uses email as stable identifier (parents have no KNVB ID).
 */
function computeParentHash(email, data) {
  const payload = stableStringify({ email: email, data: data || {} });
  return computeHash(payload);
}

/**
 * Insert or update parent records in bulk.
 * Each parent: { email, data }
 */
function upsertParents(db, parents) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_parents (
      email,
      data_json,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @email,
      @data_json,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(email) DO UPDATE SET
      data_json = excluded.data_json,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = parents.map((parent) => {
    const data = parent.data || {};
    // Store the full parent object (including childKnvbIds) in data_json
    const fullParent = {
      data: data,
      childKnvbIds: parent.childKnvbIds || []
    };
    return {
      email: parent.email,
      data_json: stableStringify(fullParent),
      source_hash: computeParentHash(parent.email, data),
      last_seen_at: now,
      created_at: now
    };
  });

  insertMany(rows);
}

/**
 * Get parents needing sync (source_hash != last_synced_hash).
 * If force=true, return all parents regardless of sync state.
 * Returns: [{ email, data, source_hash, rondo_club_id }]
 */
function getParentsNeedingSync(db, force = false) {
  const stmt = force
    ? db.prepare(`
      SELECT email, data_json, source_hash, rondo_club_id
      FROM rondo_club_parents
      ORDER BY email ASC
    `)
    : db.prepare(`
      SELECT email, data_json, source_hash, rondo_club_id
      FROM rondo_club_parents
      WHERE last_synced_hash IS NULL OR last_synced_hash != source_hash
      ORDER BY email ASC
    `);

  return stmt.all().map((row) => {
    const parsed = JSON.parse(row.data_json);
    // Support both old format (data directly) and new format (data + childKnvbIds)
    const data = parsed.data || parsed;
    const childKnvbIds = parsed.childKnvbIds || [];
    return {
      email: row.email,
      data: data,
      childKnvbIds: childKnvbIds,
      source_hash: row.source_hash,
      rondo_club_id: row.rondo_club_id
    };
  });
}

/**
 * Update sync state after successful parent sync to Rondo Club.
 * Stores WordPress post ID for future updates/deletes.
 */
function updateParentSyncState(db, email, sourceHash, rondoClubId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_parents
    SET last_synced_at = ?, last_synced_hash = ?, rondo_club_id = ?
    WHERE email = ?
  `);
  stmt.run(now, sourceHash, rondoClubId || null, email);
}

/**
 * Delete parent from tracking table.
 */
function deleteParent(db, email) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_parents
    WHERE email = ?
  `);
  stmt.run(email);
}

/**
 * Reset all parent rondo_club_ids (after server-side duplicate merge).
 * This clears rondo_club_id and last_synced_hash so parents will be re-synced.
 * The next sync will use email lookup to find existing persons.
 * @param {Object} db - SQLite database connection
 * @returns {number} Number of parents reset
 */
function resetParentRondoClubIds(db) {
  const stmt = db.prepare(`
    UPDATE rondo_club_parents
    SET rondo_club_id = NULL,
        last_synced_hash = NULL,
        last_synced_at = NULL
  `);
  const result = stmt.run();
  return result.changes;
}

/**
 * Find tracked parents not in provided list (for orphan detection).
 * Returns parents that exist in DB but not in emails array.
 */
function getParentsNotInList(db, emails) {
  if (!emails || emails.length === 0) {
    // All tracked parents are "not in list" if list is empty
    const stmt = db.prepare(`
      SELECT email, rondo_club_id
      FROM rondo_club_parents
      ORDER BY email ASC
    `);
    return stmt.all();
  }

  const placeholders = emails.map(() => '?').join(', ');
  const stmt = db.prepare(`
    SELECT email, rondo_club_id
    FROM rondo_club_parents
    WHERE email NOT IN (${placeholders})
    ORDER BY email ASC
  `);

  return stmt.all(...emails);
}

/**
 * Get members by photo state (for photo sync operations)
 * @param {Object} db - SQLite database connection
 * @param {string} state - Photo state to filter by
 * @returns {Array<{knvb_id: string, email: string, person_image_date: string, rondo_club_id: number}>}
 */
function getMembersByPhotoState(db, state) {
  const stmt = db.prepare(`
    SELECT knvb_id, email, person_image_date, rondo_club_id
    FROM rondo_club_members
    WHERE photo_state = ?
    ORDER BY knvb_id ASC
  `);
  return stmt.all(state);
}

/**
 * Get members needing photo download
 * @param {Object} db - SQLite database connection
 * @returns {Array<{knvb_id: string, rondo_club_id: number}>}
 */
function getMembersNeedingPhotoDownload(db) {
  const stmt = db.prepare(`
    SELECT knvb_id, rondo_club_id
    FROM rondo_club_members
    WHERE photo_state = 'pending_download'
    ORDER BY knvb_id ASC
  `);
  return stmt.all();
}

/**
 * Get KNVB IDs of members needing photo download (lightweight query for functions pipeline filter)
 * @param {Object} db - SQLite database connection
 * @returns {Set<string>} Set of KNVB IDs
 */
function getMembersNeedingPhotoDownloadKnvbIds(db) {
  const stmt = db.prepare(`
    SELECT knvb_id FROM rondo_club_members WHERE photo_state = 'pending_download'
  `);
  return new Set(stmt.all().map(row => row.knvb_id));
}

/**
 * Update photo state after download/upload/delete operations
 * @param {Object} db - SQLite database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {string} newState - New photo state
 */
function updatePhotoState(db, knvbId, newState) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_members
    SET photo_state = ?, photo_state_updated_at = ?
    WHERE knvb_id = ?
  `);
  stmt.run(newState, now, knvbId);
}

/**
 * Clear photo state to no_photo (after successful deletion)
 * Also clears person_image_date to prevent re-triggering
 * @param {Object} db - SQLite database connection
 * @param {string} knvbId - Member KNVB ID
 */
function clearPhotoState(db, knvbId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_members
    SET photo_state = 'no_photo', person_image_date = NULL, photo_state_updated_at = ?
    WHERE knvb_id = ?
  `);
  stmt.run(now, knvbId);
}


/**
 * Compute hash for important date tracking
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 */
function computeDateHash(knvbId, dateType, dateValue) {
  const payload = stableStringify({ knvb_id: knvbId, date_type: dateType, date_value: dateValue });
  return computeHash(payload);
}

/**
 * Upsert important date record
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {string} dateType - Date type (e.g., 'birth_date')
 * @param {string} dateValue - Date value (YYYY-MM-DD)
 */
function upsertImportantDate(db, knvbId, dateType, dateValue) {
  const now = new Date().toISOString();
  const sourceHash = computeDateHash(knvbId, dateType, dateValue);

  const stmt = db.prepare(`
    INSERT INTO rondo_club_important_dates (
      knvb_id, date_type, date_value, source_hash, created_at
    )
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(knvb_id, date_type) DO UPDATE SET
      date_value = excluded.date_value,
      source_hash = excluded.source_hash
  `);
  stmt.run(knvbId, dateType, dateValue, sourceHash, now);
}

/**
 * Get important dates needing sync (new or changed)
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 * @param {Object} db - Database connection
 * @param {boolean} force - Force sync all dates
 * @returns {Array<{knvb_id: string, date_type: string, date_value: string, source_hash: string, rondo_club_date_id: number|null}>}
 */
function getImportantDatesNeedingSync(db, force = false) {
  const stmt = force
    ? db.prepare(`
        SELECT d.knvb_id, d.date_type, d.date_value, d.source_hash, d.rondo_club_date_id, m.rondo_club_id
        FROM rondo_club_important_dates d
        JOIN rondo_club_members m ON d.knvb_id = m.knvb_id
        WHERE m.rondo_club_id IS NOT NULL
        ORDER BY d.knvb_id ASC
      `)
    : db.prepare(`
        SELECT d.knvb_id, d.date_type, d.date_value, d.source_hash, d.rondo_club_date_id, m.rondo_club_id
        FROM rondo_club_important_dates d
        JOIN rondo_club_members m ON d.knvb_id = m.knvb_id
        WHERE m.rondo_club_id IS NOT NULL
          AND (d.last_synced_hash IS NULL OR d.last_synced_hash != d.source_hash)
        ORDER BY d.knvb_id ASC
      `);
  return stmt.all();
}

/**
 * Update important date sync state after successful sync
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {string} dateType - Date type
 * @param {string} sourceHash - Source hash that was synced
 * @param {number} rondoClubDateId - WordPress post ID of the important date
 */
function updateImportantDateSyncState(db, knvbId, dateType, sourceHash, rondoClubDateId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_important_dates
    SET last_synced_at = ?, last_synced_hash = ?, rondo_club_date_id = ?
    WHERE knvb_id = ? AND date_type = ?
  `);
  stmt.run(now, sourceHash, rondoClubDateId, knvbId, dateType);
}

/**
 * Get important dates for members no longer in Sportlink (for deletion)
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 * @param {Object} db - Database connection
 * @param {Array<string>} currentKnvbIds - Current member KNVB IDs
 * @returns {Array<{knvb_id: string, date_type: string, rondo_club_date_id: number}>}
 */
function getOrphanImportantDates(db, currentKnvbIds) {
  if (!currentKnvbIds || currentKnvbIds.length === 0) {
    const stmt = db.prepare(`
      SELECT knvb_id, date_type, rondo_club_date_id
      FROM rondo_club_important_dates
      WHERE rondo_club_date_id IS NOT NULL
    `);
    return stmt.all();
  }

  const placeholders = currentKnvbIds.map(() => '?').join(', ');
  const stmt = db.prepare(`
    SELECT knvb_id, date_type, rondo_club_date_id
    FROM rondo_club_important_dates
    WHERE knvb_id NOT IN (${placeholders})
      AND rondo_club_date_id IS NOT NULL
  `);
  return stmt.all(...currentKnvbIds);
}

/**
 * Delete important date record from tracking
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {string} dateType - Date type
 */
function deleteImportantDate(db, knvbId, dateType) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_important_dates
    WHERE knvb_id = ? AND date_type = ?
  `);
  stmt.run(knvbId, dateType);
}

/**
 * Get all tracked important dates count
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 */
function getImportantDatesCount(db) {
  const stmt = db.prepare('SELECT COUNT(*) as count FROM rondo_club_important_dates');
  return stmt.get().count;
}

/**
 * Get synced important dates count
 * @deprecated v2.3 - Birthday sync now uses fields.birthdate on person records
 */
function getSyncedImportantDatesCount(db) {
  const stmt = db.prepare('SELECT COUNT(*) as count FROM rondo_club_important_dates WHERE rondo_club_date_id IS NOT NULL');
  return stmt.get().count;
}

/**
 * Compute SHA-256 hash of team data for change detection.
 * Uses team name as identifier.
 */
function computeTeamHash(teamName) {
  const payload = stableStringify({ team_name: teamName });
  return computeHash(payload);
}

/**
 * Insert or update team records in bulk.
 * Each team: team_name (string)
 */
function upsertTeams(db, teamNames) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_teams (
      team_name,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @team_name,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(team_name) DO UPDATE SET
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = teamNames.map((teamName) => ({
    team_name: teamName,
    source_hash: computeTeamHash(teamName),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get teams needing sync (source_hash != last_synced_hash).
 * If force=true, return all teams regardless of sync state.
 * Returns: [{ team_name, source_hash, rondo_club_id }]
 */
function getTeamsNeedingSync(db, force = false) {
  const stmt = force
    ? db.prepare(`
      SELECT team_name, sportlink_id, game_activity, gender, source_hash, rondo_club_id, last_synced_hash
      FROM rondo_club_teams
      ORDER BY team_name ASC
    `)
    : db.prepare(`
      SELECT team_name, sportlink_id, game_activity, gender, source_hash, rondo_club_id, last_synced_hash
      FROM rondo_club_teams
      WHERE last_synced_hash IS NULL OR last_synced_hash != source_hash
      ORDER BY team_name ASC
    `);

  return stmt.all();
}

/**
 * Update sync state after successful team sync to Rondo Club.
 * Stores WordPress post ID for future updates/deletes.
 */
function updateTeamSyncState(db, sportlinkId, sourceHash, rondoClubId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_teams
    SET last_synced_at = ?, last_synced_hash = ?, rondo_club_id = ?
    WHERE sportlink_id = ?
  `);
  stmt.run(now, sourceHash, rondoClubId || null, sportlinkId);
}

/**
 * Get all teams with their rondo_club_id (for Phase 14 mapping).
 * Returns: [{ team_name, team_code, rondo_club_id }]
 */
function getAllTeams(db) {
  const stmt = db.prepare(`
    SELECT team_name, team_code, sportlink_id, rondo_club_id, name_variants, game_activity
    FROM rondo_club_teams
    WHERE rondo_club_id IS NOT NULL
    ORDER BY team_name ASC
  `);
  return stmt.all();
}

/**
 * Compute SHA-256 hash of work history for change detection.
 * Includes the current role so role-only changes are synced.
 */
function computeWorkHistoryHash(knvbId, teamName, roleDescription = '') {
  const payload = stableStringify({
    knvb_id: knvbId,
    team_name: teamName,
    role_description: roleDescription || ''
  });
  return computeHash(payload);
}

/**
 * Insert or update work history records in bulk.
 * Each record: { knvb_id, team_name, role_description, is_backfill }
 */
function upsertWorkHistory(db, workHistoryRecords) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_work_history (
      knvb_id,
      team_name,
      is_backfill,
      source_hash,
      created_at
    )
    VALUES (
      @knvb_id,
      @team_name,
      @is_backfill,
      @source_hash,
      @created_at
    )
    ON CONFLICT(knvb_id, team_name) DO UPDATE SET
      source_hash = excluded.source_hash,
      is_backfill = excluded.is_backfill
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = workHistoryRecords.map((record) => ({
    knvb_id: record.knvb_id,
    team_name: record.team_name,
    is_backfill: record.is_backfill ? 1 : 0,
    source_hash: computeWorkHistoryHash(record.knvb_id, record.team_name, record.role_description),
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get work history records needing sync (hash changed or force).
 * Joins with rondo_club_members to get rondo_club_id for each member.
 * Returns: [{ knvb_id, team_name, is_backfill, source_hash, rondo_club_id, rondo_club_work_history_id }]
 */
function getWorkHistoryNeedingSync(db, force = false) {
  const stmt = force
    ? db.prepare(`
        SELECT w.knvb_id, w.team_name, w.is_backfill, w.source_hash,
               w.rondo_club_work_history_id, m.rondo_club_id
        FROM rondo_club_work_history w
        JOIN rondo_club_members m ON w.knvb_id = m.knvb_id
        WHERE m.rondo_club_id IS NOT NULL
        ORDER BY w.knvb_id ASC, w.team_name ASC
      `)
    : db.prepare(`
        SELECT w.knvb_id, w.team_name, w.is_backfill, w.source_hash,
               w.rondo_club_work_history_id, m.rondo_club_id
        FROM rondo_club_work_history w
        JOIN rondo_club_members m ON w.knvb_id = m.knvb_id
        WHERE m.rondo_club_id IS NOT NULL
          AND (w.last_synced_hash IS NULL OR w.last_synced_hash != w.source_hash)
        ORDER BY w.knvb_id ASC, w.team_name ASC
      `);
  return stmt.all();
}

/**
 * Get all work history for a member.
 * Returns: [{ team_name, is_backfill, last_synced_at, rondo_club_work_history_id }]
 */
function getMemberWorkHistory(db, knvbId) {
  const stmt = db.prepare(`
    SELECT team_name, is_backfill, source_hash, last_synced_hash,
           last_synced_at, rondo_club_work_history_id
    FROM rondo_club_work_history
    WHERE knvb_id = ?
    ORDER BY team_name ASC
  `);
  return stmt.all(knvbId);
}

/**
 * Get all work history grouped by member.
 * Returns Map<knvb_id, Set<team_name>> for change detection.
 */
function getWorkHistoryByMember(db) {
  const stmt = db.prepare(`
    SELECT knvb_id, team_name
    FROM rondo_club_work_history
    ORDER BY knvb_id ASC
  `);
  const rows = stmt.all();

  const memberTeams = new Map();
  rows.forEach(row => {
    if (!memberTeams.has(row.knvb_id)) {
      memberTeams.set(row.knvb_id, new Set());
    }
    memberTeams.get(row.knvb_id).add(row.team_name);
  });

  return memberTeams;
}

/**
 * Update work history sync state after successful sync.
 * Stores WordPress work_history row index (rondo_club_work_history_id) for future updates.
 */
function updateWorkHistorySyncState(db, knvbId, teamName, sourceHash, rondoClubWorkHistoryId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_work_history
    SET last_synced_at = ?, last_synced_hash = ?, rondo_club_work_history_id = ?
    WHERE knvb_id = ? AND team_name = ?
  `);
  stmt.run(now, sourceHash, rondoClubWorkHistoryId, knvbId, teamName);
}

/**
 * Delete a work history record from tracking.
 */
function deleteWorkHistory(db, knvbId, teamName) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_work_history
    WHERE knvb_id = ? AND team_name = ?
  `);
  stmt.run(knvbId, teamName);
}

/**
 * Delete all work history records for a member.
 */
function deleteAllMemberWorkHistory(db, knvbId) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_work_history
    WHERE knvb_id = ?
  `);
  stmt.run(knvbId);
}

/**
 * Compute SHA-256 hash for team with metadata.
 */
function computeTeamMetadataHash(teamName, metadata) {
  const payload = stableStringify({
    team_name: teamName,
    sportlink_id: metadata.sportlink_id,
    game_activity: metadata.game_activity,
    gender: metadata.gender,
    player_count: metadata.player_count,
    staff_count: metadata.staff_count
  });
  return computeHash(payload);
}

/**
 * Insert or update team records with extended metadata.
 * Each team: { team_name, sportlink_id, game_activity, gender, player_count, staff_count }
 *
 * Uses sportlink_id as the conflict key so team renames are handled correctly:
 * - If a team is renamed in Sportlink, the existing row is updated with the new name
 * - The rondo_club_id (WordPress post ID) is preserved, allowing the WordPress title to be updated
 */
function upsertTeamsWithMetadata(db, teams) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_teams (
      team_name,
      sportlink_id,
      team_code,
      game_activity,
      gender,
      player_count,
      staff_count,
      name_variants,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @team_name,
      @sportlink_id,
      @team_code,
      @game_activity,
      @gender,
      @player_count,
      @staff_count,
      @name_variants,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(sportlink_id) DO UPDATE SET
      team_name = excluded.team_name,
      team_code = excluded.team_code,
      game_activity = excluded.game_activity,
      gender = excluded.gender,
      player_count = excluded.player_count,
      staff_count = excluded.staff_count,
      name_variants = excluded.name_variants,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = teams.map((team) => ({
    team_name: team.team_name,
    sportlink_id: team.sportlink_id || null,
    team_code: team.team_code || null,
    game_activity: team.game_activity || null,
    gender: team.gender || null,
    player_count: team.player_count || null,
    staff_count: team.staff_count || null,
    name_variants: team.name_variants || null,
    source_hash: computeTeamMetadataHash(team.team_name, team),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Compute hash for team member record.
 */
function computeTeamMemberHash(sportlinkTeamId, sportlinkPersonId, roleDescription) {
  const payload = stableStringify({
    sportlink_team_id: sportlinkTeamId,
    sportlink_person_id: sportlinkPersonId,
    role_description: roleDescription
  });
  return computeHash(payload);
}

/**
 * Insert or update team member records in bulk.
 * Each member: { sportlink_team_id, sportlink_person_id, role_description }
 */
function upsertTeamMembers(db, members) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO sportlink_team_members (
      sportlink_team_id,
      sportlink_person_id,
      role_description,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @sportlink_team_id,
      @sportlink_person_id,
      @role_description,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(sportlink_team_id, sportlink_person_id) DO UPDATE SET
      role_description = excluded.role_description,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = members.map((member) => ({
    sportlink_team_id: member.sportlink_team_id,
    sportlink_person_id: member.sportlink_person_id,
    role_description: member.role_description || null,
    source_hash: computeTeamMemberHash(
      member.sportlink_team_id,
      member.sportlink_person_id,
      member.role_description
    ),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get team member role for a given KNVB ID and team name.
 * Looks up via sportlink_team_members joined with rondo_club_teams.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID (PublicPersonId)
 * @param {string} teamName - Team name to lookup
 * @returns {string|null} - Role description or null if not found
 */
function getTeamMemberRole(db, knvbId, teamName) {
  const stmt = db.prepare(`
    SELECT tm.role_description
    FROM sportlink_team_members tm
    JOIN rondo_club_teams t ON tm.sportlink_team_id = t.sportlink_id
    WHERE tm.sportlink_person_id = ?
      AND (t.team_name = ? COLLATE NOCASE OR t.team_code = ? COLLATE NOCASE)
  `);
  const row = stmt.get(knvbId, teamName, teamName);
  return row?.role_description || null;
}

/**
 * Return the complete current team-assignment snapshot from the freshly
 * downloaded rosters. This is more authoritative than UnionTeams/ClubTeams
 * strings on the separate member-search export and uses canonical team names.
 */
function getAllCurrentTeamAssignments(db) {
  return db.prepare(`
    SELECT tm.sportlink_person_id AS knvb_id,
           t.team_name,
           tm.role_description
    FROM sportlink_team_members tm
    JOIN rondo_club_teams t ON tm.sportlink_team_id = t.sportlink_id
    WHERE tm.role_description IS NOT NULL
      AND tm.role_description != ''
    ORDER BY tm.sportlink_person_id, t.team_name
  `).all();
}

/**
 * Look up the rondo_club_id for a member's team using sportlink_team_members.
 * Used as fallback when team_code is ambiguous (shared by multiple teams).
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID (PublicPersonId)
 * @param {string} teamCode - Ambiguous team code to resolve
 * @returns {number|null} - rondo_club_id or null if not found
 */
function resolveTeamForMember(db, knvbId, teamCode) {
  const stmt = db.prepare(`
    SELECT DISTINCT t.rondo_club_id
    FROM sportlink_team_members tm
    JOIN rondo_club_teams t ON tm.sportlink_team_id = t.sportlink_id
    WHERE tm.sportlink_person_id = ?
      AND (t.team_code = ? COLLATE NOCASE OR t.team_name = ? COLLATE NOCASE)
      AND t.rondo_club_id IS NOT NULL
  `);
  const rows = stmt.all(knvbId, teamCode, teamCode);
  // A member may play in both same-named teams. The detailed membership sync
  // handles those by PublicTeamId; the name-based quick sync must not guess.
  return rows.length === 1 ? rows[0].rondo_club_id : null;
}

/**
 * Clear all team members before fresh import.
 * @param {Object} db - Database connection
 */
function clearTeamMembers(db) {
  db.exec('DELETE FROM sportlink_team_members');
}

/**
 * Get team by sportlink_id.
 * @param {Object} db - Database connection
 * @param {string} sportlinkId - Sportlink team ID
 * @returns {Object|null} - Team record or null
 */
function getTeamBySportlinkId(db, sportlinkId) {
  const stmt = db.prepare(`
    SELECT team_name, sportlink_id, rondo_club_id, game_activity, gender, player_count, staff_count
    FROM rondo_club_teams
    WHERE sportlink_id = ?
  `);
  return stmt.get(sportlinkId) || null;
}


/**
 * Find teams in database that are not in the current team list (orphans).
 * @param {Object} db - Database connection
 * @param {Array<string>} currentTeamNames - Current team names from Sportlink
 * @returns {Array<{team_name: string, rondo_club_id: number}>}
 */
function getOrphanTeams(db, currentTeamNames) {
  if (!currentTeamNames || currentTeamNames.length === 0) {
    // All tracked teams are orphans if list is empty
    const stmt = db.prepare(`
      SELECT team_name, rondo_club_id
      FROM rondo_club_teams
      ORDER BY team_name ASC
    `);
    return stmt.all();
  }

  const placeholders = currentTeamNames.map(() => '?').join(', ');
  const stmt = db.prepare(`
    SELECT team_name, rondo_club_id
    FROM rondo_club_teams
    WHERE team_name COLLATE NOCASE NOT IN (${placeholders})
    ORDER BY team_name ASC
  `);

  return stmt.all(...currentTeamNames);
}

/**
 * Delete a team from tracking database.
 * @param {Object} db - Database connection
 * @param {string} teamName - Team name to delete
 */
function deleteTeam(db, teamName) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_teams
    WHERE team_name = ? COLLATE NOCASE
  `);
  stmt.run(teamName);
}

/**
 * Delete a team by sportlink_id.
 * @param {Object} db - Database connection
 * @param {string} sportlinkId - Sportlink team ID to delete
 */
function deleteTeamBySportlinkId(db, sportlinkId) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_teams
    WHERE sportlink_id = ?
  `);
  stmt.run(sportlinkId);
}

/**
 * Get all teams for sync operation (includes all columns needed).
 * @param {Object} db - Database connection
 * @returns {Array<{team_name: string, sportlink_id: string, rondo_club_id: number, source_hash: string, last_synced_hash: string}>}
 */
function getAllTeamsForSync(db) {
  const stmt = db.prepare(`
    SELECT team_name, sportlink_id, game_activity, gender, rondo_club_id, source_hash, last_synced_hash
    FROM rondo_club_teams
    ORDER BY team_name ASC
  `);
  return stmt.all();
}

/**
 * Find teams in database that are not in the current Sportlink data (orphans).
 * Uses sportlink_id for comparison to handle team renames correctly.
 * @param {Object} db - Database connection
 * @param {Array<string>} currentSportlinkIds - Current Sportlink team IDs from download
 * @returns {Array<{team_name: string, sportlink_id: string, rondo_club_id: number}>}
 */
function getOrphanTeamsBySportlinkId(db, currentSportlinkIds) {
  if (!currentSportlinkIds || currentSportlinkIds.length === 0) {
    // All tracked teams are orphans if list is empty
    const stmt = db.prepare(`
      SELECT team_name, sportlink_id, rondo_club_id
      FROM rondo_club_teams
      ORDER BY team_name ASC
    `);
    return stmt.all();
  }

  const placeholders = currentSportlinkIds.map(() => '?').join(', ');
  const stmt = db.prepare(`
    SELECT team_name, sportlink_id, rondo_club_id
    FROM rondo_club_teams
    WHERE sportlink_id IS NULL
       OR sportlink_id NOT IN (${placeholders})
    ORDER BY team_name ASC
  `);

  return stmt.all(...currentSportlinkIds);
}

// ============================================================================
// COMMISSIE FUNCTIONS
// ============================================================================

/**
 * Compute SHA-256 hash of commissie data for change detection.
 */
function computeCommissieHash(commissieName, sportlinkId = null) {
  const payload = stableStringify({ commissie_name: commissieName, sportlink_id: sportlinkId });
  return computeHash(payload);
}

/**
 * Insert or update commissie records in bulk.
 * Each commissie: { commissie_name, sportlink_id }
 */
function upsertCommissies(db, commissies) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_commissies (
      commissie_name,
      sportlink_id,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @commissie_name,
      @sportlink_id,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(commissie_name) DO UPDATE SET
      sportlink_id = COALESCE(excluded.sportlink_id, rondo_club_commissies.sportlink_id),
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = commissies.map((commissie) => ({
    commissie_name: commissie.commissie_name,
    sportlink_id: commissie.sportlink_id || null,
    source_hash: computeCommissieHash(commissie.commissie_name, commissie.sportlink_id),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get commissies needing sync (source_hash != last_synced_hash).
 * If force=true, return all commissies regardless of sync state.
 * Returns: [{ commissie_name, sportlink_id, source_hash, rondo_club_id }]
 */
function getCommissiesNeedingSync(db, force = false) {
  const stmt = force
    ? db.prepare(`
      SELECT commissie_name, sportlink_id, source_hash, rondo_club_id, last_synced_hash
      FROM rondo_club_commissies
      ORDER BY commissie_name ASC
    `)
    : db.prepare(`
      SELECT commissie_name, sportlink_id, source_hash, rondo_club_id, last_synced_hash
      FROM rondo_club_commissies
      WHERE last_synced_hash IS NULL OR last_synced_hash != source_hash
      ORDER BY commissie_name ASC
    `);

  return stmt.all();
}

/**
 * Update sync state after successful commissie sync to Rondo Club.
 */
function updateCommissieSyncState(db, commissieName, sourceHash, rondoClubId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_commissies
    SET last_synced_at = ?, last_synced_hash = ?, rondo_club_id = ?
    WHERE commissie_name = ?
  `);
  stmt.run(now, sourceHash, rondoClubId || null, commissieName);
}

/**
 * Get all commissies with their rondo_club_id.
 * Returns: [{ commissie_name, rondo_club_id }]
 */
function getAllCommissies(db) {
  const stmt = db.prepare(`
    SELECT commissie_name, rondo_club_id
    FROM rondo_club_commissies
    WHERE rondo_club_id IS NOT NULL
    ORDER BY commissie_name ASC
  `);
  return stmt.all();
}

/**
 * Get a commissie by name.
 * @param {Object} db - Database connection
 * @param {string} name - Commissie name
 * @returns {Object|null} - Commissie record or null
 */
function getCommissieByName(db, name) {
  const stmt = db.prepare(`
    SELECT commissie_name, sportlink_id, rondo_club_id, source_hash, last_synced_hash
    FROM rondo_club_commissies
    WHERE commissie_name = ?
  `);
  return stmt.get(name) || null;
}

/**
 * Delete a commissie from tracking database.
 * @param {Object} db - Database connection
 * @param {string} commissieName - Commissie name to delete
 */
function deleteCommissie(db, commissieName) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_commissies
    WHERE commissie_name = ?
  `);
  stmt.run(commissieName);
}

/**
 * Find commissies in database that are not in the current list (orphans).
 * @param {Object} db - Database connection
 * @param {Array<string>} currentNames - Current commissie names from Sportlink
 * @returns {Array<{commissie_name: string, rondo_club_id: number}>}
 */
function getOrphanCommissies(db, currentNames) {
  if (!currentNames || currentNames.length === 0) {
    // Safety: empty currentNames means we have no reference data.
    // Returning all commissies as "orphans" would be destructive.
    return [];
  }

  const placeholders = currentNames.map(() => '?').join(', ');
  const stmt = db.prepare(`
    SELECT commissie_name, rondo_club_id
    FROM rondo_club_commissies
    WHERE commissie_name NOT IN (${placeholders})
    ORDER BY commissie_name ASC
  `);

  return stmt.all(...currentNames);
}

// ============================================================================
// MEMBER FUNCTIONS (Club-level functions like "Voorzitter")
// ============================================================================

/**
 * Compute hash for member function record.
 */
function computeMemberFunctionHash(knvbId, functionDescription, relationStart, relationEnd, isActive) {
  const payload = stableStringify({
    knvb_id: knvbId,
    function_description: functionDescription,
    relation_start: relationStart,
    relation_end: relationEnd,
    is_active: isActive
  });
  return computeHash(payload);
}

/**
 * Insert or update member function records in bulk.
 * Each function: { knvb_id, function_description, relation_start, relation_end, is_active }
 */
function upsertMemberFunctions(db, functions) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO sportlink_member_functions (
      knvb_id,
      function_description,
      relation_start,
      relation_end,
      is_active,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @knvb_id,
      @function_description,
      @relation_start,
      @relation_end,
      @is_active,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(knvb_id, function_description) DO UPDATE SET
      relation_start = excluded.relation_start,
      relation_end = excluded.relation_end,
      is_active = excluded.is_active,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = functions.map((func) => ({
    knvb_id: func.knvb_id,
    function_description: func.function_description,
    relation_start: func.relation_start || null,
    relation_end: func.relation_end || null,
    is_active: func.is_active ? 1 : 0,
    source_hash: computeMemberFunctionHash(
      func.knvb_id,
      func.function_description,
      func.relation_start,
      func.relation_end,
      func.is_active
    ),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get all member functions for a member.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @returns {Array<{function_description: string, relation_start: string, relation_end: string, is_active: number}>}
 */
function getMemberFunctions(db, knvbId) {
  const stmt = db.prepare(`
    SELECT function_description, relation_start, relation_end, is_active
    FROM sportlink_member_functions
    WHERE knvb_id = ?
    ORDER BY function_description ASC
  `);
  return stmt.all(knvbId);
}

/**
 * Get all cached member functions, including ended functions.
 */
function getAllMemberFunctions(db) {
  return db.prepare(`
    SELECT knvb_id, function_description, relation_start, relation_end, is_active
    FROM sportlink_member_functions
    ORDER BY knvb_id ASC, function_description ASC
  `).all();
}

/**
 * Get all active member functions.
 * @param {Object} db - Database connection
 * @returns {Array<{knvb_id: string, function_description: string, relation_start: string}>}
 */
function getAllActiveMemberFunctions(db) {
  const stmt = db.prepare(`
    SELECT knvb_id, function_description, relation_start, relation_end
    FROM sportlink_member_functions
    WHERE is_active = 1
    ORDER BY knvb_id ASC
  `);
  return stmt.all();
}

/**
 * Clear all member functions for fresh import.
 * @param {Object} db - Database connection
 */
function clearMemberFunctions(db) {
  db.exec('DELETE FROM sportlink_member_functions');
}

/**
 * Clear all member functions for one member before storing a complete snapshot.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 */
function clearMemberFunctionsForMember(db, knvbId) {
  db.prepare('DELETE FROM sportlink_member_functions WHERE knvb_id = ?').run(knvbId);
}

// ============================================================================
// MEMBER COMMITTEES (Committee memberships like "Jeugdcommissie")
// ============================================================================

/**
 * Compute hash for member committee record.
 */
function computeMemberCommitteeHash(knvbId, committeeName, roleName, relationStart, relationEnd, isActive) {
  const payload = stableStringify({
    knvb_id: knvbId,
    committee_name: committeeName,
    role_name: roleName,
    relation_start: relationStart,
    relation_end: relationEnd,
    is_active: isActive
  });
  return computeHash(payload);
}

/**
 * Insert or update member committee records in bulk.
 * Each committee: { knvb_id, committee_name, sportlink_committee_id, role_name, relation_start, relation_end, is_active }
 */
function upsertMemberCommittees(db, committees) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO sportlink_member_committees (
      knvb_id,
      committee_name,
      sportlink_committee_id,
      role_name,
      relation_start,
      relation_end,
      is_active,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @knvb_id,
      @committee_name,
      @sportlink_committee_id,
      @role_name,
      @relation_start,
      @relation_end,
      @is_active,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(knvb_id, committee_name) DO UPDATE SET
      sportlink_committee_id = excluded.sportlink_committee_id,
      role_name = excluded.role_name,
      relation_start = excluded.relation_start,
      relation_end = excluded.relation_end,
      is_active = excluded.is_active,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = committees.map((comm) => ({
    knvb_id: comm.knvb_id,
    committee_name: comm.committee_name,
    sportlink_committee_id: comm.sportlink_committee_id || null,
    role_name: comm.role_name || null,
    relation_start: comm.relation_start || null,
    relation_end: comm.relation_end || null,
    is_active: comm.is_active ? 1 : 0,
    source_hash: computeMemberCommitteeHash(
      comm.knvb_id,
      comm.committee_name,
      comm.role_name,
      comm.relation_start,
      comm.relation_end,
      comm.is_active
    ),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get all member committees for a member.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @returns {Array<{committee_name: string, role_name: string, relation_start: string, relation_end: string, is_active: number}>}
 */
function getMemberCommittees(db, knvbId) {
  const stmt = db.prepare(`
    SELECT committee_name, role_name, relation_start, relation_end, is_active
    FROM sportlink_member_committees
    WHERE knvb_id = ?
    ORDER BY committee_name ASC
  `);
  return stmt.all(knvbId);
}

/**
 * Get all cached committee memberships, including ended memberships.
 */
function getAllMemberCommittees(db) {
  return db.prepare(`
    SELECT knvb_id, committee_name, role_name, relation_start, relation_end, is_active
    FROM sportlink_member_committees
    ORDER BY knvb_id ASC, committee_name ASC
  `).all();
}

/**
 * Get all active member committees.
 * @param {Object} db - Database connection
 * @returns {Array<{knvb_id: string, committee_name: string, role_name: string, relation_start: string}>}
 */
function getAllActiveMemberCommittees(db) {
  const stmt = db.prepare(`
    SELECT knvb_id, committee_name, role_name, relation_start, relation_end
    FROM sportlink_member_committees
    WHERE is_active = 1
    ORDER BY knvb_id ASC
  `);
  return stmt.all();
}

/**
 * Clear all member committees for fresh import.
 * @param {Object} db - Database connection
 */
function clearMemberCommittees(db) {
  db.exec('DELETE FROM sportlink_member_committees');
}

/**
 * Clear all committee memberships for one member before storing a complete snapshot.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 */
function clearMemberCommitteesForMember(db, knvbId) {
  db.prepare('DELETE FROM sportlink_member_committees WHERE knvb_id = ?').run(knvbId);
}

/**
 * Get all unique committee names from member committees.
 * @param {Object} db - Database connection
 * @returns {Array<string>} - Unique committee names
 */
function getUniqueCommitteeNames(db) {
  const stmt = db.prepare(`
    SELECT DISTINCT committee_name
    FROM sportlink_member_committees
    ORDER BY committee_name ASC
  `);
  return stmt.all().map(row => row.committee_name);
}

// ============================================================================
// COMMISSIE WORK HISTORY (Work history for commissie memberships)
// ============================================================================

/**
 * Compute hash for commissie work history record.
 */
function computeCommissieWorkHistoryHash(knvbId, commissieName, roleName, isActive) {
  const payload = stableStringify({
    knvb_id: knvbId,
    commissie_name: commissieName,
    role_name: roleName,
    is_active: isActive
  });
  return computeHash(payload);
}

/**
 * Insert or update commissie work history records in bulk.
 * Each record: { knvb_id, commissie_name, is_backfill }
 */
function upsertCommissieWorkHistory(db, records) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_commissie_work_history (
      knvb_id,
      commissie_name,
      role_name,
      is_backfill,
      source_hash,
      created_at
    )
    VALUES (
      @knvb_id,
      @commissie_name,
      @role_name,
      @is_backfill,
      @source_hash,
      @created_at
    )
    ON CONFLICT(knvb_id, commissie_name, role_name) DO UPDATE SET
      source_hash = excluded.source_hash,
      is_backfill = excluded.is_backfill
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = records.map((record) => ({
    knvb_id: record.knvb_id,
    commissie_name: record.commissie_name,
    role_name: record.role_name || null,
    is_backfill: record.is_backfill ? 1 : 0,
    source_hash: computeCommissieWorkHistoryHash(
      record.knvb_id,
      record.commissie_name,
      record.role_name,
      record.is_active
    ),
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get commissie work history records needing sync.
 * Joins with rondo_club_members to get rondo_club_id for each member.
 */
function getCommissieWorkHistoryNeedingSync(db, force = false) {
  const stmt = force
    ? db.prepare(`
        SELECT w.knvb_id, w.commissie_name, w.role_name, w.is_backfill, w.source_hash,
               w.rondo_club_work_history_id, m.rondo_club_id
        FROM rondo_club_commissie_work_history w
        JOIN rondo_club_members m ON w.knvb_id = m.knvb_id
        WHERE m.rondo_club_id IS NOT NULL
        ORDER BY w.knvb_id ASC, w.commissie_name ASC
      `)
    : db.prepare(`
        SELECT w.knvb_id, w.commissie_name, w.role_name, w.is_backfill, w.source_hash,
               w.rondo_club_work_history_id, m.rondo_club_id
        FROM rondo_club_commissie_work_history w
        JOIN rondo_club_members m ON w.knvb_id = m.knvb_id
        WHERE m.rondo_club_id IS NOT NULL
          AND (w.last_synced_hash IS NULL OR w.last_synced_hash != w.source_hash)
        ORDER BY w.knvb_id ASC, w.commissie_name ASC
      `);
  return stmt.all();
}

/**
 * Get all commissie work history for a member.
 */
function getMemberCommissieWorkHistory(db, knvbId) {
  const stmt = db.prepare(`
    SELECT commissie_name, role_name, is_backfill, last_synced_at, rondo_club_work_history_id
    FROM rondo_club_commissie_work_history
    WHERE knvb_id = ?
    ORDER BY commissie_name ASC, role_name ASC
  `);
  return stmt.all(knvbId);
}

/**
 * Update commissie work history sync state after successful sync.
 */
function updateCommissieWorkHistorySyncState(db, knvbId, commissieName, roleName, sourceHash, rondoClubWorkHistoryId) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE rondo_club_commissie_work_history
    SET last_synced_at = ?, last_synced_hash = ?, rondo_club_work_history_id = ?
    WHERE knvb_id = ? AND commissie_name = ? AND (role_name = ? OR (role_name IS NULL AND ? IS NULL))
  `);
  stmt.run(now, sourceHash, rondoClubWorkHistoryId, knvbId, commissieName, roleName, roleName);
}

/**
 * Delete a commissie work history record from tracking.
 */
function deleteCommissieWorkHistory(db, knvbId, commissieName, roleName) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_commissie_work_history
    WHERE knvb_id = ? AND commissie_name = ? AND (role_name = ? OR (role_name IS NULL AND ? IS NULL))
  `);
  stmt.run(knvbId, commissieName, roleName, roleName);
}

/**
 * Delete all commissie work history records for a member.
 */
function deleteAllMemberCommissieWorkHistory(db, knvbId) {
  const stmt = db.prepare(`
    DELETE FROM rondo_club_commissie_work_history
    WHERE knvb_id = ?
  `);
  stmt.run(knvbId);
}

// ============================================================================
// MEMBER FREE FIELDS (FreeScout ID, VOG datum from Sportlink /other tab)
// ============================================================================

/**
 * Compute hash for member free fields record.
 */
function computeMemberFreeFieldsHash(knvbId, freescoutId, vogDatum, hasFinancialBlock, photoUrl, photoDate, remarks = {}) {
  const payload = stableStringify({
    knvb_id: knvbId,
    freescout_id: freescoutId,
    vog_datum: vogDatum,
    has_financial_block: hasFinancialBlock,
    photo_url: photoUrl,
    photo_date: photoDate,
    remarks: remarks
  });
  return computeHash(payload);
}

/**
 * Insert or update member free fields records in bulk.
 * Each record: { knvb_id, freescout_id, vog_datum, has_financial_block, photo_url, photo_date, remark1..remark8 }
 */
function upsertMemberFreeFields(db, records) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO sportlink_member_free_fields (
      knvb_id,
      freescout_id,
      vog_datum,
      remark1,
      remark2,
      remark3,
      remark4,
      remark5,
      remark6,
      remark7,
      remark8,
      has_financial_block,
      photo_url,
      photo_date,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @knvb_id,
      @freescout_id,
      @vog_datum,
      @remark1,
      @remark2,
      @remark3,
      @remark4,
      @remark5,
      @remark6,
      @remark7,
      @remark8,
      @has_financial_block,
      @photo_url,
      @photo_date,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(knvb_id) DO UPDATE SET
      freescout_id = excluded.freescout_id,
      vog_datum = excluded.vog_datum,
      remark1 = excluded.remark1,
      remark2 = excluded.remark2,
      remark3 = excluded.remark3,
      remark4 = excluded.remark4,
      remark5 = excluded.remark5,
      remark6 = excluded.remark6,
      remark7 = excluded.remark7,
      remark8 = excluded.remark8,
      has_financial_block = excluded.has_financial_block,
      photo_url = excluded.photo_url,
      photo_date = excluded.photo_date,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = records.map((record) => ({
    knvb_id: record.knvb_id,
    freescout_id: record.freescout_id || null,
    vog_datum: record.vog_datum || null,
    remark1: record.remark1 || null,
    remark2: record.remark2 || null,
    remark3: record.remark3 || null,
    remark4: record.remark4 || null,
    remark5: record.remark5 || null,
    remark6: record.remark6 || null,
    remark7: record.remark7 || null,
    remark8: record.remark8 || null,
    has_financial_block: record.has_financial_block !== undefined ? record.has_financial_block : 0,
    photo_url: record.photo_url || null,
    photo_date: record.photo_date || null,
    source_hash: computeMemberFreeFieldsHash(
      record.knvb_id,
      record.freescout_id,
      record.vog_datum,
      record.has_financial_block !== undefined ? record.has_financial_block : 0,
      record.photo_url,
      record.photo_date,
      {
        remark1: record.remark1 || null,
        remark2: record.remark2 || null,
        remark3: record.remark3 || null,
        remark4: record.remark4 || null,
        remark5: record.remark5 || null,
        remark6: record.remark6 || null,
        remark7: record.remark7 || null,
        remark8: record.remark8 || null
      }
    ),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get free fields for a specific member by KNVB ID.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @returns {{freescout_id: number|null, vog_datum: string|null, has_financial_block: number, photo_url: string|null, photo_date: string|null, remark1?: string|null, remark2?: string|null, remark3?: string|null, remark4?: string|null, remark5?: string|null, remark6?: string|null, remark7?: string|null, remark8?: string|null}|null}
 */
function getMemberFreeFieldsByKnvbId(db, knvbId) {
  const stmt = db.prepare(`
    SELECT freescout_id, vog_datum, has_financial_block, photo_url, photo_date,
           remark1, remark2, remark3, remark4, remark5, remark6, remark7, remark8
    FROM sportlink_member_free_fields
    WHERE knvb_id = ?
  `);
  return stmt.get(knvbId) || null;
}

/**
 * Get all member free fields.
 * @param {Object} db - Database connection
 * @returns {Array<{knvb_id: string, freescout_id: number|null, vog_datum: string|null, has_financial_block: number, photo_url: string|null, photo_date: string|null, remark1?: string|null, remark2?: string|null, remark3?: string|null, remark4?: string|null, remark5?: string|null, remark6?: string|null, remark7?: string|null, remark8?: string|null}>}
 */
function getAllMemberFreeFields(db) {
  const stmt = db.prepare(`
    SELECT knvb_id, freescout_id, vog_datum, has_financial_block, photo_url, photo_date,
           remark1, remark2, remark3, remark4, remark5, remark6, remark7, remark8
    FROM sportlink_member_free_fields
    ORDER BY knvb_id ASC
  `);
  return stmt.all();
}

/**
 * Get free field mappings (Remarks1..Remarks8 -> target field).
 * @param {Object} db - Database connection
 * @returns {Array<{source_field: string, target_field: string|null, target_scope: 'fields'|'meta', value_type: string}>}
 */
function getFreeFieldMappings(db) {
  const stmt = db.prepare(`
    SELECT source_field, target_field, target_scope, value_type
    FROM free_field_mappings
    ORDER BY CAST(REPLACE(source_field, 'Remarks', '') AS INTEGER) ASC
  `);
  return stmt.all();
}

/**
 * Upsert free field mappings.
 * @param {Object} db - Database connection
 * @param {Array<{source_field: string, target_field: string|null, target_scope: 'fields'|'meta', value_type: string}>} mappings
 */
function upsertFreeFieldMappings(db, mappings) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO free_field_mappings (source_field, target_field, target_scope, value_type, updated_at)
    VALUES (@source_field, @target_field, @target_scope, @value_type, @updated_at)
    ON CONFLICT(source_field) DO UPDATE SET
      target_field = excluded.target_field,
      target_scope = excluded.target_scope,
      value_type = excluded.value_type,
      updated_at = excluded.updated_at
  `);
  const upsertMany = db.transaction((rows) => {
    rows.forEach(row => stmt.run(row));
  });
  const rows = mappings.map((m) => ({
    source_field: m.source_field,
    target_field: m.target_field || null,
    target_scope: (m.target_scope === 'meta' ? 'meta' : 'fields'),
    value_type: m.value_type || 'string',
    updated_at: now
  }));
  upsertMany(rows);
}

/**
 * Clear member free fields for a fresh import, retaining incomplete downloads.
 * @param {Object} db - Database connection
 * @param {string[]} preserveIds - Members without a complete response
 */
function clearMemberFreeFields(db, preserveIds = []) {
  db.prepare('DELETE FROM sportlink_member_free_fields WHERE knvb_id NOT IN (SELECT value FROM json_each(?))')
    .run(JSON.stringify(preserveIds));
}

// ============================================================================
// MEMBER INVOICE DATA (Sportlink financial tab)
// ============================================================================

/**
 * Compute hash for member invoice data record.
 */
function computeMemberInvoiceDataHash(record) {
  const payload = stableStringify({
    knvb_id: record.knvb_id,
    invoice_street: record.invoice_street,
    invoice_house_number: record.invoice_house_number,
    invoice_house_number_addition: record.invoice_house_number_addition,
    invoice_postal_code: record.invoice_postal_code,
    invoice_city: record.invoice_city,
    invoice_country: record.invoice_country,
    invoice_address_is_default: record.invoice_address_is_default,
    invoice_last_name: record.invoice_last_name,
    invoice_infix: record.invoice_infix,
    invoice_initials: record.invoice_initials,
    invoice_email: record.invoice_email,
    invoice_external_code: record.invoice_external_code
  });
  return computeHash(payload);
}

/**
 * Insert or update member invoice data records in bulk.
 * Each record: { knvb_id, invoice_street, invoice_house_number, ... }
 * @param {Object} db - Database connection
 * @param {Array} records - Array of invoice data records
 */
function upsertMemberInvoiceData(db, records) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO sportlink_member_invoice_data (
      knvb_id,
      invoice_street,
      invoice_house_number,
      invoice_house_number_addition,
      invoice_postal_code,
      invoice_city,
      invoice_country,
      invoice_address_is_default,
      invoice_last_name,
      invoice_infix,
      invoice_initials,
      invoice_email,
      invoice_external_code,
      source_hash,
      last_seen_at,
      created_at
    )
    VALUES (
      @knvb_id,
      @invoice_street,
      @invoice_house_number,
      @invoice_house_number_addition,
      @invoice_postal_code,
      @invoice_city,
      @invoice_country,
      @invoice_address_is_default,
      @invoice_last_name,
      @invoice_infix,
      @invoice_initials,
      @invoice_email,
      @invoice_external_code,
      @source_hash,
      @last_seen_at,
      @created_at
    )
    ON CONFLICT(knvb_id) DO UPDATE SET
      invoice_street = excluded.invoice_street,
      invoice_house_number = excluded.invoice_house_number,
      invoice_house_number_addition = excluded.invoice_house_number_addition,
      invoice_postal_code = excluded.invoice_postal_code,
      invoice_city = excluded.invoice_city,
      invoice_country = excluded.invoice_country,
      invoice_address_is_default = excluded.invoice_address_is_default,
      invoice_last_name = excluded.invoice_last_name,
      invoice_infix = excluded.invoice_infix,
      invoice_initials = excluded.invoice_initials,
      invoice_email = excluded.invoice_email,
      invoice_external_code = excluded.invoice_external_code,
      source_hash = excluded.source_hash,
      last_seen_at = excluded.last_seen_at
  `);

  const insertMany = db.transaction((rows) => {
    rows.forEach((row) => stmt.run(row));
  });

  const rows = records.map((record) => ({
    knvb_id: record.knvb_id,
    invoice_street: record.invoice_street || null,
    invoice_house_number: record.invoice_house_number || null,
    invoice_house_number_addition: record.invoice_house_number_addition || null,
    invoice_postal_code: record.invoice_postal_code || null,
    invoice_city: record.invoice_city || null,
    invoice_country: record.invoice_country || null,
    invoice_address_is_default: record.invoice_address_is_default !== undefined ? record.invoice_address_is_default : 1,
    invoice_last_name: record.invoice_last_name || null,
    invoice_infix: record.invoice_infix || null,
    invoice_initials: record.invoice_initials || null,
    invoice_email: record.invoice_email || null,
    invoice_external_code: record.invoice_external_code || null,
    source_hash: computeMemberInvoiceDataHash(record),
    last_seen_at: now,
    created_at: now
  }));

  insertMany(rows);
}

/**
 * Get invoice data for a specific member by KNVB ID.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @returns {Object|null} - Invoice data record or null
 */
function getMemberInvoiceDataByKnvbId(db, knvbId) {
  const stmt = db.prepare(`
    SELECT
      invoice_street,
      invoice_house_number,
      invoice_house_number_addition,
      invoice_postal_code,
      invoice_city,
      invoice_country,
      invoice_address_is_default,
      invoice_last_name,
      invoice_infix,
      invoice_initials,
      invoice_email,
      invoice_external_code
    FROM sportlink_member_invoice_data
    WHERE knvb_id = ?
  `);
  return stmt.get(knvbId) || null;
}

/**
 * Get all member invoice data.
 * @param {Object} db - Database connection
 * @returns {Array} - Array of invoice data records
 */
function getAllMemberInvoiceData(db) {
  const stmt = db.prepare(`
    SELECT
      knvb_id,
      invoice_street,
      invoice_house_number,
      invoice_house_number_addition,
      invoice_postal_code,
      invoice_city,
      invoice_country,
      invoice_address_is_default,
      invoice_last_name,
      invoice_infix,
      invoice_initials,
      invoice_email,
      invoice_external_code
    FROM sportlink_member_invoice_data
    ORDER BY knvb_id ASC
  `);
  return stmt.all();
}

/**
 * Clear member invoice data for a fresh import, retaining incomplete downloads.
 * @param {Object} db - Database connection
 * @param {string[]} preserveIds - Members without a complete response
 */
function clearMemberInvoiceData(db, preserveIds = []) {
  db.prepare('DELETE FROM sportlink_member_invoice_data WHERE knvb_id NOT IN (SELECT value FROM json_each(?))')
    .run(JSON.stringify(preserveIds));
}

// ============================================================================
// CONFLICT RESOLUTION FUNCTIONS (Phase 21)
// ============================================================================

/**
 * Log a conflict resolution to the audit table.
 * @param {Object} db - Database connection
 * @param {Object} resolution - Resolution object
 * @param {string} resolution.knvb_id - Member KNVB ID
 * @param {string} resolution.field_name - Field name that had conflict
 * @param {string} resolution.sportlink_value - Value from Sportlink
 * @param {string} resolution.rondo_club_value - Value from Rondo Club
 * @param {string} resolution.sportlink_modified - Sportlink timestamp
 * @param {string} resolution.rondo_club_modified - Rondo Club timestamp
 * @param {string} resolution.winning_system - 'sportlink' or 'rondo_club'
 * @param {string} resolution.resolution_reason - Reason for resolution
 */
function logConflictResolution(db, resolution) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO conflict_resolutions (
      knvb_id,
      field_name,
      sportlink_value,
      rondo_club_value,
      sportlink_modified,
      rondo_club_modified,
      winning_system,
      resolution_reason,
      resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    resolution.knvb_id,
    resolution.field_name,
    resolution.sportlink_value,
    resolution.rondo_club_value,
    resolution.sportlink_modified,
    resolution.rondo_club_modified,
    resolution.winning_system,
    resolution.resolution_reason,
    now
  );
}

/**
 * Get conflict resolutions since a timestamp.
 * @param {Object} db - Database connection
 * @param {string|null} since - ISO timestamp or null for all
 * @returns {Array<Object>} - Array of resolution records
 */
function getConflictResolutions(db, since = null) {
  if (since) {
    const stmt = db.prepare(`
      SELECT *
      FROM conflict_resolutions
      WHERE resolved_at >= ?
      ORDER BY resolved_at DESC
    `);
    return stmt.all(since);
  } else {
    const stmt = db.prepare(`
      SELECT *
      FROM conflict_resolutions
      ORDER BY resolved_at DESC
    `);
    return stmt.all();
  }
}

/**
 * Get count of conflict resolutions since a timestamp.
 * @param {Object} db - Database connection
 * @param {string|null} since - ISO timestamp or null for total
 * @returns {number} - Count of resolutions
 */
function getConflictResolutionCount(db, since = null) {
  if (since) {
    const stmt = db.prepare(`
      SELECT COUNT(*) as count
      FROM conflict_resolutions
      WHERE resolved_at >= ?
    `);
    return stmt.get(since).count;
  } else {
    const stmt = db.prepare(`
      SELECT COUNT(*) as count
      FROM conflict_resolutions
    `);
    return stmt.get().count;
  }
}

// ============================================================================
// CHANGE DETECTION FUNCTIONS (Phase 22)
// ============================================================================

/**
 * Log a change detection to the audit table.
 * @param {Object} db - Database connection
 * @param {Object} detection - Detection object
 * @param {string} detection.knvb_id - Member KNVB ID
 * @param {string} detection.field_name - Field name that changed
 * @param {string} detection.old_value - Old field value
 * @param {string} detection.new_value - New field value
 * @param {string} detection.rondo_club_modified_gmt - Rondo Club modification timestamp
 * @param {string} detection.detection_run_id - Detection run ID
 */
function logChangeDetection(db, detection) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO rondo_club_change_detections (
      knvb_id,
      field_name,
      old_value,
      new_value,
      detected_at,
      rondo_club_modified_gmt,
      detection_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    detection.knvb_id,
    detection.field_name,
    detection.old_value,
    detection.new_value,
    now,
    detection.rondo_club_modified_gmt,
    detection.detection_run_id
  );
}

/**
 * Check whether a (knvb_id, field_name, new_value) tuple has already been
 * logged and marked synced within the given window. Used by the change
 * detector to suppress duplicate detections for members whose values can't
 * actually land in Sportlink — e.g., "Oud bondslid" members where reverse-
 * sync marks the change as "synced" without an actual write, so the local
 * data_json never converges and every subsequent forward sync re-detects
 * the same gap.
 *
 * Compares new_value as a normalized string (null and '' both treated as
 * empty) so a successful write of "foo" suppresses re-detection of "foo"
 * regardless of how either side stores nulls vs blanks.
 *
 * @param {Object} db - Database connection
 * @param {string} knvbId
 * @param {string} fieldName
 * @param {string|null} newValue
 * @param {Object} [options]
 * @param {number} [options.withinDays=30] - Window for recency check
 * @returns {boolean} True if a matching synced row exists within the window
 */
function hasRecentSyncedNoOp(db, knvbId, fieldName, newValue, options = {}) {
  const { withinDays = 30 } = options;
  const cutoff = new Date(Date.now() - withinDays * 24 * 60 * 60 * 1000).toISOString();
  const needle = newValue === null || newValue === undefined ? '' : String(newValue);
  const row = db.prepare(`
    SELECT 1
    FROM rondo_club_change_detections
    WHERE knvb_id = ?
      AND field_name = ?
      AND COALESCE(new_value, '') = ?
      AND synced_at IS NOT NULL
      AND synced_at >= ?
    LIMIT 1
  `).get(knvbId, fieldName, needle, cutoff);
  return Boolean(row);
}

/**
 * Get change detections since a timestamp.
 * @param {Object} db - Database connection
 * @param {string|null} since - ISO timestamp or null for all
 * @returns {Array<Object>} - Array of detection records
 */
function getChangeDetections(db, since = null) {
  if (since) {
    const stmt = db.prepare(`
      SELECT *
      FROM rondo_club_change_detections
      WHERE detected_at >= ?
      ORDER BY detected_at DESC
    `);
    return stmt.all(since);
  } else {
    const stmt = db.prepare(`
      SELECT *
      FROM rondo_club_change_detections
      ORDER BY detected_at DESC
    `);
    return stmt.all();
  }
}

/**
 * Get last detection time from reverse_sync_state.
 * @param {Object} db - Database connection
 * @returns {string|null} - ISO timestamp or null if never run
 */
function getLastDetectionTime(db) {
  const stmt = db.prepare(`
    SELECT last_detection_at
    FROM reverse_sync_state
    WHERE id = 1
  `);
  const row = stmt.get();
  return row ? row.last_detection_at : null;
}

/**
 * Update last detection time in reverse_sync_state.
 * @param {Object} db - Database connection
 * @param {string} timestamp - ISO timestamp
 */
function updateLastDetectionTime(db, timestamp) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO reverse_sync_state (id, last_detection_at, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      last_detection_at = excluded.last_detection_at,
      updated_at = excluded.updated_at
  `);
  stmt.run(timestamp, now);
}

/**
 * Get unsynced contact field changes for reverse sync.
 * Returns changes detected in Rondo Club that haven't been pushed to Sportlink yet.
 * @param {Object} db - Database connection
 * @returns {Array<Object>} - Array of unsynced change records
 */
function getUnsyncedContactChanges(db) {
  const stmt = db.prepare(`
    SELECT *
    FROM rondo_club_change_detections
    WHERE field_name IN ('email_1', 'email_2', 'mobile_1', 'mobile_2', 'telephone_1')
      AND synced_at IS NULL
      AND superseded_at IS NULL
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    ORDER BY detected_at ASC
  `);
  return stmt.all(new Date().toISOString());
}

/**
 * Get all unsynced field changes (all 7 tracked fields).
 * Used by multi-page reverse sync to process all field types.
 * @param {Object} db - Database connection
 * @returns {Array<Object>} - Array of unsynced change records
 */
function getUnsyncedChanges(db) {
  const stmt = db.prepare(`
    SELECT *
    FROM rondo_club_change_detections
    WHERE field_name IN (
      'email_1', 'email_2', 'mobile_1', 'mobile_2', 'telephone_1',
      'datum_vog', 'freescout_id', 'financiele_blokkade',
      'street_name', 'house_number', 'house_number_addition', 'postal_code', 'city', 'country_code'
    )
      AND synced_at IS NULL
      AND superseded_at IS NULL
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    ORDER BY knvb_id, detected_at ASC
  `);
  return stmt.all(new Date().toISOString());
}

/**
 * Mark specific field changes as synced for a member.
 * Used after successfully pushing changes to Sportlink.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {Array<string>} fieldNames - Array of field names to mark as synced
 */
function markChangesSynced(db, knvbId, fieldNames) {
  const now = new Date().toISOString();
  const placeholders = fieldNames.map(() => '?').join(',');
  const stmt = db.prepare(`
    UPDATE rondo_club_change_detections
    SET synced_at = ?, next_attempt_at = NULL, last_error = NULL
    WHERE knvb_id = ?
      AND field_name IN (${placeholders})
      AND synced_at IS NULL
      AND superseded_at IS NULL
  `);
  stmt.run(now, knvbId, ...fieldNames);
}

/**
 * Defer changes that need a person to repair Sportlink data first.
 * The first deferral raises one action request; the row is retried daily
 * without returning to the five-minute failure loop.
 */
function markChangesActionRequired(db, knvbId, fieldNames, reason, retryHours = 24) {
  const now = new Date();
  const retryAt = new Date(now.getTime() + retryHours * 60 * 60 * 1000).toISOString();
  const placeholders = fieldNames.map(() => '?').join(',');
  const params = [knvbId, ...fieldNames];
  const newlyRequired = db.prepare(`
    SELECT COUNT(*) AS count
    FROM rondo_club_change_detections
    WHERE knvb_id = ?
      AND field_name IN (${placeholders})
      AND synced_at IS NULL
      AND superseded_at IS NULL
      AND action_required_at IS NULL
  `).get(...params).count;

  const result = db.prepare(`
    UPDATE rondo_club_change_detections
    SET next_attempt_at = ?, last_error = ?,
        action_required_at = COALESCE(action_required_at, ?)
    WHERE knvb_id = ?
      AND field_name IN (${placeholders})
      AND synced_at IS NULL
      AND superseded_at IS NULL
  `).run(retryAt, reason, now.toISOString(), ...params);

  return { updated: result.changes, newlyRequired };
}

/**
 * Remove obsolete field values from the active reverse-sync queue while
 * preserving them in the audit log. A newer Rondo edit supersedes only rows
 * whose desired value no longer matches the current field value.
 *
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {string} fieldName - Canonical field name
 * @param {*} currentValue - Current value in Rondo Club
 * @returns {number} Number of pending rows superseded
 */
function supersedePendingChanges(db, knvbId, fieldName, currentValue) {
  const now = new Date().toISOString();
  const normalizedCurrentValue = currentValue === null || currentValue === undefined
    ? ''
    : String(currentValue);
  const result = db.prepare(`
    UPDATE rondo_club_change_detections
    SET superseded_at = ?
    WHERE knvb_id = ?
      AND field_name = ?
      AND synced_at IS NULL
      AND superseded_at IS NULL
      AND COALESCE(new_value, '') != ?
  `).run(now, knvbId, fieldName, normalizedCurrentValue);
  return result.changes;
}

/**
 * Update Sportlink modification timestamps for fields after reverse sync.
 * This prevents the same values from being detected as changes again.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {string[]} fieldNames - Array of field names that were synced
 */
function updateSportlinkTimestamps(db, knvbId, fieldNames) {
  const now = new Date().toISOString();
  const { SYNC_ORIGIN } = require('./sync-origin');

  // Build dynamic SET clause for specified fields
  const setClauses = fieldNames.map(field => `${field}_sportlink_modified = ?`).join(', ');
  const values = fieldNames.map(() => now);

  const sql = `
    UPDATE rondo_club_members
    SET ${setClauses}, sync_origin = ?
    WHERE knvb_id = ?
  `;

  const stmt = db.prepare(sql);
  stmt.run(...values, SYNC_ORIGIN.SYNC_REVERSE, knvbId);
}

/**
 * Update volunteer status for a member.
 * @param {Object} db - Database connection
 * @param {string} knvbId - Member KNVB ID
 * @param {boolean|number} status - Volunteer status (truthy = 1, falsy = 0)
 */
function updateVolunteerStatus(db, knvbId, status) {
  db.prepare('UPDATE rondo_club_members SET huidig_vrijwilliger = ? WHERE knvb_id = ?').run(status ? 1 : 0, knvbId);
}

/**
 * Bulk-set volunteer status: mark given KNVB IDs as volunteers, all others as non-volunteers.
 * @param {Object} db - Database connection
 * @param {Set<string>} volunteerKnvbIds - Set of KNVB IDs that are current volunteers
 */
function bulkSetVolunteerStatus(db, volunteerKnvbIds) {
  db.prepare('UPDATE rondo_club_members SET huidig_vrijwilliger = 0').run();
  if (volunteerKnvbIds.size > 0) {
    const ids = Array.from(volunteerKnvbIds);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`UPDATE rondo_club_members SET huidig_vrijwilliger = 1 WHERE knvb_id IN (${placeholders})`).run(...ids);
  }
}

/**
 * Get volunteer status map for all members.
 * @param {Object} db - Database connection
 * @returns {Map<string, number>} Map of knvb_id -> volunteer status (1 or 0)
 */
function getVolunteerStatusMap(db) {
  const rows = db.prepare('SELECT knvb_id, huidig_vrijwilliger FROM rondo_club_members').all();
  const map = new Map();
  for (const row of rows) {
    map.set(row.knvb_id, row.huidig_vrijwilliger || 0);
  }
  return map;
}

module.exports = {
  retireMemberIdentity,
  DEFAULT_DB_PATH,
  openDb,
  initDb,
  computeSourceHash,
  upsertMembers,
  adoptParentMappingsForMembers,
  getMembersNeedingSync,
  updateSyncState,
  deleteMember,
  getMembersNotInList,
  getAllTrackedMembers,
  getParentSyncMembers,
  getPlayerHistoryMembers,
  getTrackedDeathStates,
  updateTrackedDeathState,
  getMemberOwnedPersonIds,
  computeMemberTeamSignature,
  updateMemberPlayerHistorySignature,
  setPlayerHistorySkip,
  clearPlayerHistorySkip,
  listPlayerHistorySkipped,
  getActiveTrackedMembers,
  computeParentHash,
  upsertParents,
  getParentsNeedingSync,
  updateParentSyncState,
  deleteParent,
  resetParentRondoClubIds,
  getParentsNotInList,
  getMembersByPhotoState,
  getMembersNeedingPhotoDownload,
  getMembersNeedingPhotoDownloadKnvbIds,
  updatePhotoState,
  clearPhotoState,
  computeDateHash,
  upsertImportantDate,
  getImportantDatesNeedingSync,
  updateImportantDateSyncState,
  getOrphanImportantDates,
  deleteImportantDate,
  getImportantDatesCount,
  getSyncedImportantDatesCount,
  computeTeamHash,
  upsertTeams,
  getTeamsNeedingSync,
  updateTeamSyncState,
  getAllTeams,
  computeTeamMetadataHash,
  upsertTeamsWithMetadata,
  computeTeamMemberHash,
  upsertTeamMembers,
  getTeamMemberRole,
  getAllCurrentTeamAssignments,
  resolveTeamForMember,
  clearTeamMembers,
  getTeamBySportlinkId,
  getOrphanTeams,
  getOrphanTeamsBySportlinkId,
  deleteTeam,
  deleteTeamBySportlinkId,
  getAllTeamsForSync,
  computeWorkHistoryHash,
  upsertWorkHistory,
  getWorkHistoryNeedingSync,
  getMemberWorkHistory,
  getWorkHistoryByMember,
  updateWorkHistorySyncState,
  deleteWorkHistory,
  deleteAllMemberWorkHistory,
  // Commissie functions
  computeCommissieHash,
  upsertCommissies,
  getCommissiesNeedingSync,
  updateCommissieSyncState,
  getAllCommissies,
  getCommissieByName,
  deleteCommissie,
  getOrphanCommissies,
  // Member functions (club-level)
  computeMemberFunctionHash,
  upsertMemberFunctions,
  getMemberFunctions,
  getAllMemberFunctions,
  getAllActiveMemberFunctions,
  clearMemberFunctions,
  clearMemberFunctionsForMember,
  // Member committees
  computeMemberCommitteeHash,
  upsertMemberCommittees,
  getMemberCommittees,
  getAllMemberCommittees,
  getAllActiveMemberCommittees,
  clearMemberCommittees,
  clearMemberCommitteesForMember,
  getUniqueCommitteeNames,
  // Commissie work history
  computeCommissieWorkHistoryHash,
  upsertCommissieWorkHistory,
  getCommissieWorkHistoryNeedingSync,
  getMemberCommissieWorkHistory,
  updateCommissieWorkHistorySyncState,
  deleteCommissieWorkHistory,
  deleteAllMemberCommissieWorkHistory,
  // Member free fields (FreeScout ID, VOG datum)
  computeMemberFreeFieldsHash,
  upsertMemberFreeFields,
  getMemberFreeFieldsByKnvbId,
  getAllMemberFreeFields,
  getFreeFieldMappings,
  upsertFreeFieldMappings,
  clearMemberFreeFields,
  // Member invoice data (Sportlink financial tab)
  computeMemberInvoiceDataHash,
  upsertMemberInvoiceData,
  getMemberInvoiceDataByKnvbId,
  getAllMemberInvoiceData,
  clearMemberInvoiceData,
  // Conflict resolution (Phase 21)
  logConflictResolution,
  getConflictResolutions,
  getConflictResolutionCount,
  // Change detection (Phase 22)
  logChangeDetection,
  hasRecentSyncedNoOp,
  getChangeDetections,
  getLastDetectionTime,
  updateLastDetectionTime,
  // Reverse sync tracking (Phase 23)
  getUnsyncedContactChanges,
  markChangesSynced,
  markChangesActionRequired,
  supersedePendingChanges,
  updateSportlinkTimestamps,
  // Multi-page reverse sync (Phase 24)
  getUnsyncedChanges,
  // Volunteer status (Quick 016)
  updateVolunteerStatus,
  bulkSetVolunteerStatus,
  getVolunteerStatusMap
};
