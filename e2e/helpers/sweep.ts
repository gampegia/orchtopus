// The secret sweep (plan Task 21): finds planted seed strings in every file below some folders,
// as UTF-8 and as UTF-16LE (a PowerShell redirect or a Windows tool writes the latter). It reads
// bytes, so a log, a SQLite file and its WAL are all covered alike. A link or junction is not
// followed (it could point out of the folder or loop) and is not skipped quietly either: the
// sweep fails and names it, because what it points to could hold the leak. A file that cannot be read
// fails the sweep, because a file the sweep skipped could hold the leak; a caller that knows a
// file is locked by the running app says so with `onUnreadable`.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type SweepEncoding = 'utf8' | 'utf16le';

export interface SweepHit {
  file: string;
  seed: string;
  encoding: SweepEncoding;
}

export interface SweepOptions {
  /**
   * Called for a file that cannot be read (a lock held by the running app). Without it the
   * sweep throws. A vanished file (ENOENT) is ignored: a temp file may go while the sweep runs.
   */
  onUnreadable?: (file: string, error: Error) => void;
}

const ENCODINGS: readonly SweepEncoding[] = ['utf8', 'utf16le'];

function filesBelow(folder: string, found: string[], links: string[]) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) links.push(path);
    else if (entry.isDirectory()) filesBelow(path, found, links);
    else if (entry.isFile()) found.push(path);
  }
}

/** Every `(file, seed, encoding)` where the file holds the seed's bytes. Nothing found is `[]`. */
export function sweepFolders(
  folders: string[],
  seeds: readonly string[],
  options: SweepOptions = {},
): SweepHit[] {
  if (seeds.some((seed) => seed === '')) throw new Error('An empty seed would match every file');
  const needles = seeds.flatMap((seed) =>
    ENCODINGS.map((encoding) => ({ seed, encoding, bytes: Buffer.from(seed, encoding) })),
  );
  const files: string[] = [];
  const links: string[] = [];
  for (const folder of folders) filesBelow(folder, files, links);
  if (links.length > 0) {
    throw new Error(`The sweep does not follow links; found: ${links.join(', ')}`);
  }
  const hits: SweepHit[] = [];
  for (const file of files) {
    let content: Buffer;
    try {
      content = readFileSync(file);
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      if (failure.code === 'ENOENT') continue;
      if (options.onUnreadable === undefined) throw failure;
      options.onUnreadable(file, failure);
      continue;
    }
    for (const { seed, encoding, bytes } of needles) {
      if (content.includes(bytes)) hits.push({ file, seed, encoding });
    }
  }
  return hits;
}
