// The hash check of the guard, the launcher, the helper and the key (spec 2.3, 5.1), and the
// restore before every session start and resume (the start checks call prepareGuardForStart).
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { GuardRestoredPayload, IntegrityChangedPayload } from '../../shared/events';
import { writeBundle, type WriteFile } from './install';
import {
  absPath,
  manifestOf,
  relKey,
  sha256,
  type GuardBundle,
  type GuardManifest,
  type GuardPaths,
} from './manifest';

export type EventSink = {
  (type: 'guard.restored', payload: GuardRestoredPayload): void;
  (type: 'integrity.changed', payload: IntegrityChangedPayload): void;
};

export class GuardIntegrityError extends Error {
  constructor(readonly changed: readonly string[]) {
    super(`The Orchtopus guard could not be restored: ${changed.join(', ')}`);
    this.name = 'GuardIntegrityError';
  }
}

/** The hash of a file on disk, or null when it cannot be read. */
export async function hashOnDisk(file: string): Promise<string | null> {
  try {
    return sha256(await readFile(file));
  } catch {
    return null;
  }
}

/** Claude Code writes type files into a plugin's .claude-plugin\types\; temp files are ours. */
function isExpectedExtra(key: string, guardKey: string): boolean {
  const inner = key.slice(guardKey.length + 1).toLowerCase();
  return inner.startsWith('.claude-plugin\\types\\') || inner.endsWith('.tmp');
}

/** Files in the guard folder that are not in the manifest, as manifest keys. */
export async function extraGuardFiles(
  paths: GuardPaths,
  manifest: GuardManifest,
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(paths.guardDir, { recursive: true });
  } catch {
    return [];
  }
  const guardKey = relKey(paths, paths.guardDir);
  const extras: string[] = [];
  for (const entry of entries) {
    const key = relKey(paths, join(paths.guardDir, entry));
    if (key in manifest.files || isExpectedExtra(key, guardKey)) continue;
    // Folders are listed too; only files count.
    if ((await hashOnDisk(absPath(paths, key))) !== null) extras.push(key);
  }
  return extras;
}

/** Changed, missing and extra files; the key is checked against the key in memory. */
export async function checkIntegrity(
  paths: GuardPaths,
  manifest: GuardManifest,
  publicKeyPem: string,
): Promise<{ ok: true } | { ok: false; changed: string[] }> {
  const changed: string[] = [];
  const keyKey = relKey(paths, paths.decisionKeyFile);
  if (manifest.files[keyKey] !== sha256(publicKeyPem)) changed.push(keyKey);
  for (const [key, expected] of Object.entries(manifest.files)) {
    if (changed.includes(key)) continue;
    if ((await hashOnDisk(absPath(paths, key))) !== expected) changed.push(key);
  }
  changed.push(...(await extraGuardFiles(paths, manifest)));
  return changed.length === 0 ? { ok: true } : { ok: false, changed };
}

/** Puts the bundle's bytes back and removes extra files in the guard folder. */
export async function restoreFromBundle(
  paths: GuardPaths,
  bundle: GuardBundle,
  keys: readonly string[],
  write?: WriteFile,
): Promise<void> {
  const inBundle = keys.filter((key) => bundle.files.has(key));
  await writeBundle(paths, bundle, inBundle, write);
  for (const key of keys) {
    if (!bundle.files.has(key)) await rm(absPath(paths, key), { force: true });
  }
}

/**
 * Before a start or resume: check, restore what differs, append guard.restored and check again.
 * Throws GuardIntegrityError when the guard still differs after the restore.
 */
export async function prepareGuardForStart(
  paths: GuardPaths,
  bundle: GuardBundle,
  emit: EventSink,
  deps: { write?: WriteFile } = {},
): Promise<GuardManifest> {
  const manifest = manifestOf(bundle);
  const keyPem = bundle.files.get(relKey(paths, paths.decisionKeyFile))?.toString('utf8') ?? '';
  const first = await checkIntegrity(paths, manifest, keyPem);
  if (first.ok) return manifest;
  try {
    await restoreFromBundle(paths, bundle, first.changed, deps.write);
  } catch {
    throw new GuardIntegrityError(first.changed);
  }
  emit('guard.restored', { files: first.changed });
  const second = await checkIntegrity(paths, manifest, keyPem);
  if (!second.ok) throw new GuardIntegrityError(second.changed);
  return manifest;
}
