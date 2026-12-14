import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../shared/hash';
import type { Db } from './db';
import { openStore, readEvents, type Store } from './event-log';
import { checkpointOrThrow, MIGRATIONS, migrate, type Migration } from './migrations';
import { getAction } from './projections';
import { makeTempDir, type TempDir } from './testing';

let temp: TempDir;
let stores: Store[];

beforeEach(() => {
  temp = makeTempDir();
  stores = [];
});

afterEach(() => {
  for (const s of stores) if (s.db.open) s.close();
  temp.remove();
});

function open(options?: { backupDir?: string }): Store {
  const s = openStore(temp.file('state.db'), options);
  stores.push(s);
  return s;
}

/** Writes a state.db at the given schema version and runs fill on it. */
function seed(version: number, fill: (db: Db) => void = () => undefined): void {
  const db = new Database(temp.file('state.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, { upTo: version });
  fill(db);
  db.close();
}

function insertEvent(db: Db, id: string, type: string, payload: string, sessionId?: string): void {
  db.prepare(
    `INSERT INTO events (id, type, at, project_id, session_id, payload)
     VALUES (?, ?, '2026-11-27T09:00:00.000Z', NULL, ?, ?)`,
  ).run(id, type, sessionId ?? null, payload);
}

function threeEvents(db: Db): void {
  insertEvent(db, 'e1', 'project.removed', '{}');
  insertEvent(db, 'e2', 'hook.received', '{"hookEventName":"Stop"}', 's1');
  insertEvent(db, 'e3', 'spool.damaged', '{"file":"x","reason":"y"}');
}

function backups(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

describe('migrations', () => {
  it('a fresh file reaches version 4 and takes no backup', () => {
    const backupDir = temp.file('backup');
    const s = open({ backupDir });
    expect(MIGRATIONS).toHaveLength(4);
    expect(s.db.pragma('user_version', { simple: true })).toBe(4);
    expect(backups(backupDir)).toEqual([]);
  });

  it('a version 1 file and a version 2 file with events migrate to 4 and keep every event', () => {
    for (const version of [1, 2]) {
      seed(version, threeEvents);
      const s = open({ backupDir: temp.file('backup') });
      expect(s.db.pragma('user_version', { simple: true })).toBe(4);
      const events = readEvents(s.db);
      expect(events.slice(0, 3).map((e) => [e.id, e.payload])).toEqual([
        ['e1', {}],
        ['e2', { hookEventName: 'Stop' }],
        ['e3', { file: 'x', reason: 'y' }],
      ]);
      s.close();
      temp.remove();
      temp = makeTempDir();
    }
  });

  it('from version 2: takes VACUUM INTO state-v2.db before migration 3 and state-v3.db before migration 4, and keeps only state-v3.db', () => {
    seed(2, threeEvents);
    const backupDir = temp.file('backup');
    const taken: string[][] = [];
    const db = new Database(temp.file('state.db'));
    // Record the backups present while each pending migration runs.
    const watched = MIGRATIONS.map((m): Migration => ({
      ...m,
      run: (inner) => {
        taken.push(backups(backupDir));
        m.run?.(inner);
      },
    }));
    migrate(db, { backupDir, migrations: watched });
    db.close();
    expect(taken).toEqual([['state-v2.db'], ['state-v3.db']]);
    expect(backups(backupDir)).toEqual(['state-v3.db']);
  });

  it('a failing migration rolls back and leaves user_version unchanged', () => {
    seed(2, threeEvents);
    const db = new Database(temp.file('state.db'));
    const failing: Migration = {
      sql: 'CREATE TABLE half_done (id TEXT);',
      run: () => {
        throw new Error('injected failure');
      },
    };
    expect(() => {
      migrate(db, { migrations: [...MIGRATIONS.slice(0, 2), failing] });
    }).toThrow('injected failure');
    expect(db.pragma('user_version', { simple: true })).toBe(2);
    expect(
      db.prepare(`SELECT name FROM sqlite_master WHERE name = 'half_done'`).get(),
    ).toBeUndefined();
    db.close();
  });

  it('synchronous is FULL', () => {
    const s = open();
    expect(s.db.pragma('synchronous', { simple: true })).toBe(2);
  });

  it('openStore without backupDir takes no backup', () => {
    seed(2, threeEvents);
    const s = open();
    expect(s.db.pragma('user_version', { simple: true })).toBe(4);
    expect(readdirSync(temp.dir).filter((f) => f.startsWith('state-v'))).toEqual([]);
    expect(existsSync(join(temp.dir, 'backup'))).toBe(false);
  });
});

const PROMPT = 'seed-prompt-123';

/** A M1 start input without its prompt. */
const START_BASE = {
  projectId: 'p1',
  task: 'upload-fix',
  branch: 'orch/upload-fix',
  base: 'remote',
  model: null,
  effort: null,
  mode: 'auto',
  requestId: 'request-0001',
};

function startParams(prompt: string | null): Record<string, unknown> {
  return { ...START_BASE, prompt };
}

/** An `action.started` event and its `actions` row, as M1 stored them. */
function seedAction(db: Db, actionId: string, kind: string, params: unknown): void {
  const payload = JSON.stringify({ actionId, kind, params });
  insertEvent(db, `action:${actionId}:started`, 'action.started', payload);
  db.prepare(
    `INSERT INTO actions (id, kind, status, params, steps, attempts, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, '[]', 1, '2026-11-27T09:00:00.000Z', '2026-11-27T09:00:00.000Z')`,
  ).run(actionId, kind, JSON.stringify(params));
}

function seedPrompts(db: Db): void {
  seedAction(db, 'a1', 'session.start', startParams(PROMPT));
  seedAction(db, 'a2', 'session.start', startParams(null));
  seedAction(db, 'a3', 'session.stop', { sessionId: 's1' });
}

function startedParams(s: Store, actionId: string): unknown {
  const event = readEvents(s.db).find((e) => e.id === `action:${actionId}:started`);
  return (event?.payload as { params?: unknown } | undefined)?.params;
}

describe('scrub migration (4)', () => {
  it('scrub replaces the prompt with promptSha256 and promptLength in the event and in actions.params', () => {
    seed(3, seedPrompts);
    const s = open({ backupDir: temp.file('backup') });
    const scrubbed = {
      ...START_BASE,
      promptSha256: sha256Hex(PROMPT),
      promptLength: PROMPT.length,
    };
    expect(startedParams(s, 'a1')).toEqual(scrubbed);
    expect(getAction(s.db, 'a1')?.params).toEqual(scrubbed);
    const noPrompt = { ...START_BASE, promptSha256: null, promptLength: 0 };
    expect(startedParams(s, 'a2')).toEqual(noPrompt);
    expect(getAction(s.db, 'a2')?.params).toEqual(noPrompt);
    // Other action kinds stay as they were.
    expect(startedParams(s, 'a3')).toEqual({ sessionId: 's1' });
    expect(getAction(s.db, 'a3')?.params).toEqual({ sessionId: 's1' });
  });

  it('the seeded prompt text is not in state.db or state.db-wal afterwards', () => {
    seed(3, seedPrompts);
    const file = temp.file('state.db');
    expect(readFileSync(file).includes(PROMPT)).toBe(true);
    open({ backupDir: temp.file('backup') });
    for (const name of [file, `${file}-wal`]) {
      if (existsSync(name)) expect(readFileSync(name).includes(PROMPT)).toBe(false);
    }
  });

  it('the append-only triggers exist again', () => {
    seed(3, seedPrompts);
    const s = open();
    expect(() => s.db.prepare(`UPDATE events SET type = 'x'`).run()).toThrow(
      'events are append-only',
    );
    expect(() => s.db.prepare('DELETE FROM events').run()).toThrow('events are append-only');
  });

  it('store.scrubbed is appended once with counts', () => {
    seed(3, seedPrompts);
    const s = open();
    const scrubbed = readEvents(s.db).filter((e) => e.type === 'store.scrubbed');
    expect(scrubbed).toHaveLength(1);
    expect(scrubbed[0]).toMatchObject({
      id: 'store:scrubbed:v4',
      // Only prompts that held text count; a null prompt only changes shape.
      payload: { promptsReplaced: 1, paramsReplaced: 1 },
    });
  });

  /** Opens a version 3 file whose scrub fails, then checks nothing changed. */
  function expectRolledBack(): void {
    expect(() => open()).toThrow(SyntaxError);
    const db = new Database(temp.file('state.db'));
    expect(db.pragma('user_version', { simple: true })).toBe(3);
    const triggers = db
      .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
      .all()
      .map((r) => r.name)
      .sort();
    expect(triggers).toEqual(['events_no_delete', 'events_no_update']);
    const payload = db
      .prepare<[], { payload: string }>(`SELECT payload FROM events WHERE id = 'action:a1:started'`)
      .get();
    expect(payload?.payload).toContain(PROMPT);
    const params = db
      .prepare<[], { params: string }>(`SELECT params FROM actions WHERE id = 'a1'`)
      .get();
    expect(params?.params).toContain(PROMPT);
    expect(db.prepare(`SELECT 1 FROM events WHERE type = 'store.scrubbed'`).get()).toBeUndefined();
    db.close();
  }

  it('a payload that is not JSON rolls the whole scrub back and the triggers stay', () => {
    seed(3, (db) => {
      seedPrompts(db);
      insertEvent(db, 'bad', 'action.started', 'not json');
    });
    expectRolledBack();
  });

  it('actions.params that is not JSON rolls the whole scrub back and the triggers stay', () => {
    seed(3, (db) => {
      seedPrompts(db);
      db.prepare(
        `INSERT INTO actions (id, kind, status, params, steps, attempts, created_at, updated_at)
         VALUES ('bad', 'session.start', 'pending', 'not json', '[]', 1, '2026-11-27T09:00:00.000Z', '2026-11-27T09:00:00.000Z')`,
      ).run();
    });
    expectRolledBack();
  });

  it('a crash during VACUUM leaves version 3, and the next start finishes the scrub', () => {
    seed(3, seedPrompts);
    const file = temp.file('state.db');
    const backupDir = temp.file('backup');
    const crashing = MIGRATIONS.map((m, i): Migration =>
      i === 3
        ? {
            ...m,
            after: () => {
              throw new Error('disk full');
            },
          }
        : m,
    );
    const db = new Database(file);
    expect(() => {
      migrate(db, { backupDir, migrations: crashing });
    }).toThrow('disk full');
    expect(db.pragma('user_version', { simple: true })).toBe(3);
    db.close();

    const s = open({ backupDir });
    expect(s.db.pragma('user_version', { simple: true })).toBe(4);
    for (const name of [file, `${file}-wal`]) {
      if (existsSync(name)) expect(readFileSync(name).includes(PROMPT)).toBe(false);
    }
    // The rerun skipped the scrubbed rows: still one store.scrubbed, with the first counts.
    const scrubbed = readEvents(s.db).filter((e) => e.type === 'store.scrubbed');
    expect(scrubbed.map((e) => e.payload)).toEqual([{ promptsReplaced: 1, paramsReplaced: 1 }]);
    expect(getAction(s.db, 'a1')?.params).toMatchObject({ promptSha256: sha256Hex(PROMPT) });
    expect(backups(backupDir)).toEqual(['state-v3.db']);
  });

  it('checkpointOrThrow throws while a reader holds the WAL', () => {
    seed(3, seedPrompts);
    const s = open();
    s.append({ id: 'e-new', type: 'project.removed', at: '2026-11-27T09:00:00.000Z', payload: {} });
    const reader = new Database(temp.file('state.db'));
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) FROM events').get();
    s.append({
      id: 'e-later',
      type: 'project.removed',
      at: '2026-11-27T09:00:01.000Z',
      payload: {},
    });
    s.db.pragma('busy_timeout = 0');
    expect(() => {
      checkpointOrThrow(s.db);
    }).toThrow('WAL checkpoint incomplete');
    reader.exec('COMMIT');
    reader.close();
    expect(() => {
      checkpointOrThrow(s.db);
    }).not.toThrow();
  });

  it('a second start does not scrub twice', () => {
    seed(3, seedPrompts);
    open().close();
    const s = open();
    expect(s.db.pragma('user_version', { simple: true })).toBe(4);
    expect(readEvents(s.db).filter((e) => e.type === 'store.scrubbed')).toHaveLength(1);
  });

  it('a fresh file logs no store.scrubbed', () => {
    const s = open();
    expect(readEvents(s.db)).toEqual([]);
  });
});
