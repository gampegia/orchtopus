// The rollback point taken before a schema migration (spec 5.4): `VACUUM INTO` a plain copy of
// state.db in the backup folder. Only the newest backup is kept; the one taken before the scrub
// migration (state-v3.db) still holds stored prompts and is deleted once the app is ready.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { backupSegments } from '../../shared/state-layout';
import type { Db } from './db';

const BACKUP_NAME = /^state-v\d+\.db$/;

/** The version of the file the scrub migration (migration 4) starts from. */
const SCRUB_FROM_VERSION = 3;

/** `state-v<version>.db`, the same name `backupFile` in data-folder.ts builds. */
function backupName(version: number): string {
  const segments = backupSegments(version);
  return segments[segments.length - 1] ?? '';
}

/**
 * Writes `state-v<fromVersion>.db` into backupDir with `VACUUM INTO` (outside any transaction)
 * and deletes every other `state-v*.db` there. Returns the backup's path.
 */
export function backupBeforeMigration(db: Db, backupDir: string, fromVersion: number): string {
  mkdirSync(backupDir, { recursive: true });
  const name = backupName(fromVersion);
  const file = join(backupDir, name);
  // VACUUM INTO refuses an existing target, so a backup left by an earlier attempt goes first.
  rmSync(file, { force: true });
  db.prepare('VACUUM INTO ?').run(file);
  for (const entry of readdirSync(backupDir)) {
    if (entry !== name && BACKUP_NAME.test(entry)) rmSync(join(backupDir, entry), { force: true });
  }
  return file;
}

/** Deletes the backup taken before the scrub migration; nothing else. Missing is fine. */
export function deleteScrubBackup(backupDir: string): void {
  rmSync(join(backupDir, backupName(SCRUB_FROM_VERSION)), { force: true });
}
