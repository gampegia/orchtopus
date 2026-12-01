// Schema migrations. Migration n brings the file to PRAGMA user_version = n.
import { backupBeforeMigration } from './backup';
import type { Db } from './db';

/** The append-only triggers of migration 1; the scrub (migration 4) recreates them verbatim. */
const EVENTS_NO_UPDATE = `CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;`;

const EVENTS_NO_DELETE = `CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;`;

const MIGRATION_1 = `
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT,
  payload TEXT NOT NULL
);

${EVENTS_NO_UPDATE}

${EVENTS_NO_DELETE}

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  config TEXT,
  added_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task TEXT NOT NULL,
  branch TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'feature',
  claude_session_id TEXT,
  short_id TEXT,
  mode TEXT,
  model TEXT,
  effort TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE session_state (
  session_id TEXT PRIMARY KEY,
  word TEXT,
  reason TEXT,
  observed TEXT,
  last_activity_at TEXT,
  last_stop_at TEXT,
  process_started_at TEXT,
  starting INTEGER NOT NULL DEFAULT 0,
  start_failed TEXT,
  context_pct REAL,
  context_at TEXT,
  rate_limits TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE actions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  params TEXT NOT NULL,
  steps TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

// When claude_session_id last changed (the event time), so an older /clear envelope cannot
// overwrite a newer id. NULL for rows from before this migration: the next change sets it.
const MIGRATION_2 = `
ALTER TABLE sessions ADD COLUMN claude_session_id_at TEXT;
`;

// The M2 decision core (spec 1.1, 1.4, 5.4): cases, releases and danger rules, all projections
// of the log, and the session notice. `cases.text` holds the redacted text only.
const MIGRATION_3 = `
CREATE TABLE cases (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  project_id TEXT,
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'decided', 'closed-elsewhere', 'parked')),
  tool_name TEXT,
  tool_use_id TEXT,
  input_hash TEXT NOT NULL,
  cwd TEXT NOT NULL,
  text TEXT,
  facts TEXT NOT NULL,
  counted INTEGER NOT NULL DEFAULT 1,
  identical_count INTEGER NOT NULL DEFAULT 1,
  retry_count INTEGER NOT NULL DEFAULT 0,
  decision TEXT,
  decided_at TEXT,
  delivered_at TEXT,
  close_signal TEXT,
  park_reason TEXT,
  opened_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX cases_session_state ON cases (session_id, state);
CREATE INDEX cases_session_input ON cases (session_id, input_hash, cwd);

CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  cwd TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('created', 'used', 'expired')),
  used_by TEXT,
  used_at TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE TABLE rules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  rule_text TEXT NOT NULL,
  version INTEGER NOT NULL,
  added_at TEXT NOT NULL,
  removed INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE session_state ADD COLUMN notice TEXT;
`;

/**
 * One schema step. `sql` and `run` share one transaction with the user_version bump; `after`
 * runs once that transaction has committed (VACUUM cannot run inside one).
 */
export interface Migration {
  sql?: string;
  run?: (db: Db) => void;
  after?: (db: Db) => void;
}

/** Migration 4: the scrub of stored first prompts (spec 5.4). */
const MIGRATION_4: Migration = {
  after: (db) => {
    // Deleted text survives in free pages and the WAL until both run.
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  },
};

export const MIGRATIONS: readonly Migration[] = [
  { sql: MIGRATION_1 },
  { sql: MIGRATION_2 },
  { sql: MIGRATION_3 },
  MIGRATION_4,
];

export interface MigrateOptions {
  /** Where the pre-migration backup goes; without it no backup is taken. */
  backupDir?: string;
  /** Stops at this version (tests seed older files). */
  upTo?: number;
  /** Replaces MIGRATIONS (tests inject a failing step). */
  migrations?: readonly Migration[];
}

/**
 * Applies every migration above the file's user_version, each in its own transaction. A file
 * that already had a schema (user_version >= 1) gets a backup before each pending migration;
 * a fresh file has nothing to roll back to.
 */
export function migrate(db: Db, options: MigrateOptions = {}): void {
  const list = options.migrations ?? MIGRATIONS;
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > list.length) {
    throw new Error(`state.db has schema version ${String(current)}, newer than this app supports`);
  }
  const target = Math.min(options.upTo ?? list.length, list.length);
  const { backupDir } = options;
  for (let from = current; from < target; from += 1) {
    const migration = list[from];
    if (migration === undefined) break;
    if (backupDir !== undefined && current >= 1) backupBeforeMigration(db, backupDir, from);
    const version = from + 1;
    db.transaction(() => {
      if (migration.sql !== undefined) db.exec(migration.sql);
      migration.run?.(db);
      db.pragma(`user_version = ${String(version)}`);
    })();
    migration.after?.(db);
  }
}
