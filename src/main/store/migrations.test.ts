import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from './db';
import { openStore, readEvents, type Store } from './event-log';
import { MIGRATIONS, migrate, type Migration } from './migrations';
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
