// The rollback point taken before a schema migration (spec 5.4): `VACUUM INTO` a plain copy of
// state.db in the backup folder. Only the newest backup is kept. Backups taken before the scrub
// migration (state-v1.db to state-v3.db) still hold stored prompts and are deleted once the app
// is ready.
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { backupSegments } from '../../shared/state-layout';
import type { Db } from './db';

const BACKUP_NAME = /^state-v(\d+)\.db$/;

/** The version of the file the scrub migration (migration 4) starts from. */
const SCRUB_FROM_VERSION = 3;

/** `state-v<version>.db`, the same name `backupFile` in data-folder.ts builds. */
function backupName(version: number): string {
  const segments = backupSegments(version);
  return segments[segments.length - 1] ?? '';
}

/**
 * Writes `state-v<fromVersion>.db` into backupDir with `VACUUM INTO` (outside any transaction),
 * flushes it to disk and deletes every other `state-v*.db` there. Returns the backup's path.
 */
export function backupBeforeMigration(db: Db, backupDir: string, fromVersion: number): string {
  mkdirSync(backupDir, { recursive: true });
  const name = backupName(fromVersion);
  const file = join(backupDir, name);
  // VACUUM INTO refuses an existing target, so a backup left by an earlier attempt goes first.
  rmSync(file, { force: true });
  db.prepare('VACUUM INTO ?').run(file);
  // VACUUM INTO does not sync its output; the migration that follows must not outrun it.
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (const entry of readdirSync(backupDir)) {
    if (entry !== name && BACKUP_NAME.test(entry)) rmSync(join(backupDir, entry), { force: true });
  }
  return file;
}

export interface DeleteScrubBackupResult {
  deleted: string[];
  /** Paths that could not be deleted after every retry; the caller logs them. */
  failed: string[];
}

export interface DeleteScrubBackupDeps {
  /** Replaces the file removal (tests). */
  rm?: (path: string) => void;
  /** Attempts per file on EBUSY or EPERM (a virus scanner holds it); default 5. */
  attempts?: number;
  /** Synchronous pause between attempts; default 100 ms. */
  pause?: (ms: number) => void;
}

const RETRY_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM']);

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function pauseSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Deletes every backup that may still hold stored prompts: `state-v<n>.db` with n <= 3.
 * Never throws: a missing folder or file counts as deleted, a locked file is retried and then
 * reported in `failed`.
 */
export function deleteScrubBackup(
  backupDir: string,
  deps: DeleteScrubBackupDeps = {},
): DeleteScrubBackupResult {
  const remove =
    deps.rm ??
    ((path: string) => {
      rmSync(path);
    });
  const attempts = deps.attempts ?? 5;
  const pause = deps.pause ?? pauseSync;
  const result: DeleteScrubBackupResult = { deleted: [], failed: [] };
  let entries: string[];
  try {
    entries = readdirSync(backupDir);
  } catch {
    return result;
  }
  for (const entry of entries) {
    const match = BACKUP_NAME.exec(entry);
    if (match === null || Number(match[1]) > SCRUB_FROM_VERSION) continue;
    const path = join(backupDir, entry);
    for (let attempt = 1; ; attempt += 1) {
      try {
        remove(path);
        result.deleted.push(path);
        break;
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT') {
          result.deleted.push(path);
          break;
        }
        if (code === undefined || !RETRY_CODES.has(code) || attempt >= attempts) {
          result.failed.push(path);
          break;
        }
        pause(100);
      }
    }
  }
  return result;
}
