// Opens state.db: WAL journal, synchronous FULL, foreign keys on, migrations applied.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from './migrations';

export type Db = Database.Database;

export interface OpenOptions {
  /** Where a pre-migration backup goes (`<state>\secret\backup`); none is taken without it. */
  backupDir?: string;
}

export function openDatabase(file: string, options: OpenOptions = {}): Db {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.pragma('journal_mode = WAL');
    // In WAL mode the default (NORMAL) can lose the last commits on power loss, and decisions
    // are logged before they run (spec 5.4).
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    migrate(db, options.backupDir === undefined ? {} : { backupDir: options.backupDir });
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
