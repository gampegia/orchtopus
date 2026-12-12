// Reads and imports parked danger records written to <state>\spool\parked\ while the app was
// down or a classify timed out/failed (spec 1.1, 3.5).
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseParkRecord, type ParkRecord } from '../../shared/park-record';
import type { CaseService } from '../cases/types';
import type { StatePaths } from '../data-folder';

const MAX_PARKED_BYTES = 64 * 1024;

/** Reads every valid `ParkRecord` JSON file in `<state>\spool\parked\`. */
export async function readParkedRecords(
  paths: Pick<StatePaths, 'parkedDir'>,
): Promise<{ records: ParkRecord[]; files: string[] }> {
  try {
    const dirStat = await lstat(paths.parkedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { records: [], files: [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], files: [] };
    throw error;
  }
  let names: string[];
  try {
    names = await readdir(paths.parkedDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], files: [] };
    throw error;
  }
  const records: ParkRecord[] = [];
  const files: string[] = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const full = join(paths.parkedDir, name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PARKED_BYTES) continue;
      const raw: unknown = JSON.parse(await readFile(full, 'utf8'));
      const record = parseParkRecord(raw);
      if (record !== null) {
        records.push(record);
        files.push(full);
      }
    } catch {
      // Leave unreadable or torn files untouched; valid parked records are still imported.
    }
  }
  return { records, files };
}

/** Imports parked danger records into the case service and deletes imported files. */
export async function importParkedDir(
  cases: Pick<CaseService, 'importParked'>,
  paths: Pick<StatePaths, 'parkedDir'>,
): Promise<number> {
  const { records, files } = await readParkedRecords(paths);
  if (records.length === 0) return 0;
  cases.importParked(records);
  await Promise.all(files.map((file) => rm(file, { force: true })));
  return records.length;
}
