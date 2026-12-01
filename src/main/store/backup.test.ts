import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupBeforeMigration, deleteScrubBackup } from './backup';
import { migrate } from './migrations';
import { makeTempDir, type TempDir } from './testing';

let temp: TempDir;

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
  temp.remove();
});

describe('backup', () => {
  it('deleteScrubBackup removes only state-v3.db', () => {
    const dir = temp.file('backup');
    mkdirSync(dir);
    for (const name of ['state-v2.db', 'state-v3.db', 'notes.txt']) {
      writeFileSync(join(dir, name), 'x');
    }
    deleteScrubBackup(dir);
    expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'state-v2.db']);
    // A second call (nothing left to delete) does not throw.
    deleteScrubBackup(dir);
    deleteScrubBackup(temp.file('missing'));
  });

  it('a backup opens as a database with the old user_version', () => {
    const db = new Database(temp.file('state.db'));
    db.pragma('journal_mode = WAL');
    migrate(db, { upTo: 2 });
    db.prepare(
      `INSERT INTO events (id, type, at, payload) VALUES ('e1', 'project.removed', '2026-11-27T09:00:00.000Z', '{}')`,
    ).run();
    const dir = temp.file('secret-backup');
    writeFileSync(temp.file('state-v1.db'), 'x');
    const file = backupBeforeMigration(db, dir, 2);
    db.close();

    expect(file).toBe(join(dir, 'state-v2.db'));
    const copy = new Database(file, { readonly: true });
    expect(copy.pragma('user_version', { simple: true })).toBe(2);
    expect(copy.prepare('SELECT id FROM events').all()).toEqual([{ id: 'e1' }]);
    copy.close();
    // Only the backup dir is touched.
    expect(existsSync(temp.file('state-v1.db'))).toBe(true);
  });

  it('keeps only the newest backup', () => {
    const db = new Database(temp.file('state.db'));
    migrate(db, { upTo: 2 });
    const dir = temp.file('backup');
    backupBeforeMigration(db, dir, 2);
    backupBeforeMigration(db, dir, 2);
    backupBeforeMigration(db, dir, 3);
    db.close();
    expect(readdirSync(dir)).toEqual(['state-v3.db']);
  });
});
