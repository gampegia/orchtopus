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
  it('deleteScrubBackup removes every state-v<n>.db up to v3 and nothing else', () => {
    const dir = temp.file('backup');
    mkdirSync(dir);
    for (const name of ['state-v1.db', 'state-v2.db', 'state-v3.db', 'state-v4.db', 'notes.txt']) {
      writeFileSync(join(dir, name), 'x');
    }
    const result = deleteScrubBackup(dir);
    expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'state-v4.db']);
    expect(result.failed).toEqual([]);
    expect(result.deleted.sort()).toEqual(
      ['state-v1.db', 'state-v2.db', 'state-v3.db'].map((n) => join(dir, n)),
    );
    // Nothing left to delete, or no folder at all, does not throw.
    expect(deleteScrubBackup(dir)).toEqual({ deleted: [], failed: [] });
    expect(deleteScrubBackup(temp.file('missing'))).toEqual({ deleted: [], failed: [] });
  });

  it('deleteScrubBackup retries a locked file, treats ENOENT as deleted and reports what stays', () => {
    const dir = temp.file('backup');
    mkdirSync(dir);
    for (const name of ['state-v1.db', 'state-v2.db', 'state-v3.db']) {
      writeFileSync(join(dir, name), 'x');
    }
    const fail = (code: string): never => {
      throw Object.assign(new Error(code), { code });
    };
    const calls: string[] = [];
    let busyV3 = 2;
    const pauses: number[] = [];
    const result = deleteScrubBackup(dir, {
      attempts: 3,
      pause: (ms) => pauses.push(ms),
      rm: (path) => {
        calls.push(path);
        if (path.endsWith('state-v1.db')) fail('EPERM');
        if (path.endsWith('state-v2.db')) fail('ENOENT');
        if (busyV3 > 0) {
          busyV3 -= 1;
          fail('EBUSY');
        }
      },
    });
    expect(result).toEqual({
      deleted: [join(dir, 'state-v2.db'), join(dir, 'state-v3.db')],
      failed: [join(dir, 'state-v1.db')],
    });
    // v1: 3 attempts; v2: 1; v3: 2 failures, then success.
    expect(calls.filter((c) => c.endsWith('state-v1.db'))).toHaveLength(3);
    expect(calls.filter((c) => c.endsWith('state-v3.db'))).toHaveLength(3);
    expect(pauses).toHaveLength(4);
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
