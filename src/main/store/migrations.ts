// Schema migrations. Migration n brings the file to PRAGMA user_version = n.
import type { StoreScrubbedPayload } from '../../shared/events';
import { sha256Hex } from '../../shared/hash';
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
ALTER TABLE session_state ADD COLUMN last_prompt_at TEXT;
`;

/**
 * One schema step. `sql` and `run` share one transaction with the user_version bump. With
 * `after`, which runs once that transaction has committed (VACUUM cannot run inside one), the
 * version is bumped only after `after` returns; such a migration must be safe to run again.
 */
export interface Migration {
  sql?: string;
  run?: (db: Db) => void;
  after?: (db: Db) => void;
}

/**
 * A stored `session.start` input with its first prompt replaced by SHA-256 and length
 * (`StoredStartParams`); null when there is nothing to replace (not an object, or already
 * scrubbed). A missing or non-string prompt counts as none: null hash, length 0.
 */
function scrubStartParams(
  params: unknown,
): { params: Record<string, unknown>; hadText: boolean } | null {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return null;
  const record = params as Record<string, unknown>;
  if (!('prompt' in record) && 'promptSha256' in record) return null;
  const { prompt, ...rest } = record;
  const text = typeof prompt === 'string' ? prompt : null;
  return {
    params: {
      ...rest,
      promptSha256: text === null ? null : sha256Hex(text),
      promptLength: text === null ? 0 : text.length,
    },
    hadText: text !== null,
  };
}

/** Rewrites stored first prompts; runs inside the migration transaction, so a throw undoes all. */
function scrubPrompts(db: Db): void {
  const hadEvents = db.prepare('SELECT 1 FROM events LIMIT 1').get() !== undefined;
  // The only place that ever changes a logged event. Any throw below rolls the drop back too.
  db.exec('DROP TRIGGER IF EXISTS events_no_update; DROP TRIGGER IF EXISTS events_no_delete;');

  let promptsReplaced = 0;
  const updateEvent = db.prepare<[string, string]>('UPDATE events SET payload = ? WHERE id = ?');
  const events = db
    .prepare<[], { id: string; payload: string }>(
      `SELECT id, payload FROM events WHERE type = 'action.started' ORDER BY seq`,
    )
    .all();
  for (const row of events) {
    // A payload that is not JSON throws here and rolls the whole scrub back.
    const payload = JSON.parse(row.payload) as { kind?: unknown; params?: unknown } | null;
    if (payload?.kind !== 'session.start') continue;
    const scrubbed = scrubStartParams(payload.params);
    if (scrubbed === null) continue;
    updateEvent.run(JSON.stringify({ ...payload, params: scrubbed.params }), row.id);
    // Counts prompts that held text; a null prompt only changes shape.
    if (scrubbed.hadText) promptsReplaced += 1;
  }

  let paramsReplaced = 0;
  const updateAction = db.prepare<[string, string]>('UPDATE actions SET params = ? WHERE id = ?');
  const actions = db
    .prepare<[], { id: string; params: string }>(
      `SELECT id, params FROM actions WHERE kind = 'session.start'`,
    )
    .all();
  for (const row of actions) {
    // Not JSON throws here and rolls the whole scrub back.
    const scrubbed = scrubStartParams(JSON.parse(row.params) as unknown);
    if (scrubbed === null) continue;
    updateAction.run(JSON.stringify(scrubbed.params), row.id);
    if (scrubbed.hadText) paramsReplaced += 1;
  }

  db.exec(`${EVENTS_NO_UPDATE}\n${EVENTS_NO_DELETE}`);

  // A fresh log has no history to account for.
  if (!hadEvents) return;
  const payload: StoreScrubbedPayload = { promptsReplaced, paramsReplaced };
  db.prepare(
    `INSERT INTO events (id, type, at, project_id, session_id, payload)
     VALUES ('store:scrubbed:v4', 'store.scrubbed', ?, NULL, NULL, ?) ON CONFLICT(id) DO NOTHING`,
  ).run(new Date().toISOString(), JSON.stringify(payload));
}

/**
 * Copies the whole WAL into state.db and truncates it; throws when a reader blocked any part,
 * because then old pages may still sit in the WAL.
 */
export function checkpointOrThrow(db: Db): void {
  const [result] = db.pragma('wal_checkpoint(TRUNCATE)') as {
    busy: number;
    log: number;
    checkpointed: number;
  }[];
  if (result === undefined || result.busy !== 0 || result.log !== result.checkpointed) {
    throw new Error(`WAL checkpoint incomplete: ${JSON.stringify(result ?? null)}`);
  }
}

/**
 * Migration 4: the scrub of stored first prompts (spec 5.4). Safe to run again: scrubbed rows
 * are skipped and `store.scrubbed` is inserted once.
 */
const MIGRATION_4: Migration = {
  run: scrubPrompts,
  after: (db) => {
    // Deleted text survives in free pages and the WAL until both run.
    db.exec('VACUUM');
    checkpointOrThrow(db);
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
    const { after } = migration;
    db.transaction(() => {
      if (migration.sql !== undefined) db.exec(migration.sql);
      migration.run?.(db);
      if (after === undefined) db.pragma(`user_version = ${String(version)}`);
    })();
    if (after !== undefined) {
      // The version moves only once `after` is done, so a crash or a full disk during it means
      // the whole migration runs again on the next start.
      after(db);
      db.pragma(`user_version = ${String(version)}`);
    }
  }
}
