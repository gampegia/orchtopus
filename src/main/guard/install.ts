// Installs the guard bundle into the state folder (spec 2.3). Every file goes through
// writeFileAtomic, so a session that loads the guard at that moment sees the old or the new
// file; a file whose bytes already match is left alone.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../fs-atomic';
import {
  absPath,
  manifestOf,
  readGuardBundle,
  type BinFiles,
  type GuardBundle,
  type GuardManifest,
  type GuardPaths,
} from './manifest';

export type WriteFile = (file: string, data: Buffer) => Promise<void>;

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch {
    return null;
  }
}

/** Writes the bundle's files (or only `keys`) whose bytes differ; returns the keys written. */
export async function writeBundle(
  paths: GuardPaths,
  bundle: GuardBundle,
  keys: readonly string[] = [...bundle.files.keys()],
  write: WriteFile = writeFileAtomic,
): Promise<string[]> {
  const written: string[] = [];
  for (const key of keys) {
    const data = bundle.files.get(key);
    if (data === undefined) continue;
    const file = absPath(paths, key);
    if ((await readOrNull(file))?.equals(data) === true) continue;
    await mkdir(dirname(file), { recursive: true });
    await write(file, data);
    written.push(key);
  }
  return written;
}

/** Installs the guard and returns its manifest (from the bundle, not from disk). */
export async function installGuard(
  paths: GuardPaths,
  blocksDir: string,
  guardBuildDir: string,
  publicKeyPem: string,
  binFiles: BinFiles = {},
): Promise<GuardManifest> {
  const bundle = await readGuardBundle(paths, blocksDir, guardBuildDir, publicKeyPem, binFiles);
  await writeBundle(paths, bundle);
  return manifestOf(bundle);
}
