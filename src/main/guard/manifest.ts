// The guard bundle and its manifest (spec 2.3, 5.1). The bundle is what the app installs into
// the state folder: the guard mod (plugin.json, hooks.json, the built register.mjs), the public
// decision key and, when the caller passes them, the launcher, the helper and its wasm files.
// The manifest (path relative to the state folder -> SHA-256) comes from the bundle and the
// in-memory key, never from the files on disk.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { StatePaths } from '../data-folder';

export const GUARD_VERSION = '1.0.0';

/** The state-folder paths the guard install, check and watch use. */
export type GuardPaths = Pick<
  StatePaths,
  'stateRoot' | 'binDir' | 'launcher' | 'helper' | 'decisionKeyFile' | 'modsDir' | 'guardDir'
>;

export interface GuardManifest {
  v: 1;
  guardVersion: string;
  /** Path relative to the state folder, with backslashes -> SHA-256 in lowercase hex. */
  files: Record<string, string>;
}

export interface GuardBundle {
  guardVersion: string;
  /** Path relative to the state folder, with backslashes -> the file's bytes. */
  files: ReadonlyMap<string, Buffer>;
}

/**
 * Bytes of the bin files the app installs itself (launcher, helper, wasm), by relative path.
 * The launcher and the helper are required: the guard runs them for every check (spec 2.3).
 */
export type BinFiles = Readonly<Record<string, Buffer>>;

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The relative manifest key of an absolute path under the state folder. */
export function relKey(paths: Pick<GuardPaths, 'stateRoot'>, file: string): string {
  return relative(paths.stateRoot, file).replaceAll('/', '\\');
}

/** The absolute path of a manifest key; rejects keys that could escape `paths.stateRoot`. */
export function absPath(paths: Pick<GuardPaths, 'stateRoot'>, key: string): string {
  const segments = key.split('\\').filter((s) => s !== '');
  if (
    key === '' ||
    key.startsWith('\\') ||
    key.startsWith('/') ||
    key.includes('/') ||
    /^[A-Za-z]:/.test(key) ||
    segments.some((s) => s === '.' || s === '..')
  ) {
    throw new Error(`invalid manifest key: ${key}`);
  }
  const base = resolve(paths.stateRoot);
  const full = resolve(base, ...segments);
  const rel = relative(base, full);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`manifest key escapes stateRoot: ${key}`);
  }
  return full;
}

/** The guard files a version folder of building-blocks/guard-mod ships, beside the build. */
const BLOCK_FILES = [
  ['.claude-plugin', 'plugin.json'],
  ['hooks', 'hooks.json'],
] as const;

/**
 * Reads the bundle: plugin.json and hooks.json from `<blocksDir>/guard-mod/<version>/`,
 * register.mjs from `guardBuildDir`, the key from memory, the bin files from the caller.
 */
export async function readGuardBundle(
  paths: GuardPaths,
  blocksDir: string,
  guardBuildDir: string,
  publicKeyPem: string,
  binFiles: BinFiles,
): Promise<GuardBundle> {
  const required = [
    paths.launcher,
    paths.helper,
    join(paths.binDir, 'web-tree-sitter.wasm'),
    join(paths.binDir, 'tree-sitter-powershell.wasm'),
  ];
  for (const file of required) {
    if (binFiles[relKey(paths, file)] === undefined) {
      throw new Error(`The guard bundle needs ${relKey(paths, file)}`);
    }
  }
  const files = new Map<string, Buffer>();
  const versionDir = join(blocksDir, 'guard-mod', GUARD_VERSION);
  for (const segments of BLOCK_FILES) {
    files.set(
      relKey(paths, join(paths.guardDir, ...segments)),
      await readFile(join(versionDir, ...segments)),
    );
  }
  files.set(
    relKey(paths, join(paths.guardDir, 'hooks', 'register.mjs')),
    await readFile(join(guardBuildDir, 'register.mjs')),
  );
  files.set(relKey(paths, paths.decisionKeyFile), Buffer.from(publicKeyPem, 'utf8'));
  for (const [key, data] of Object.entries(binFiles)) files.set(key, data);
  return { guardVersion: GUARD_VERSION, files };
}

export function manifestOf(bundle: GuardBundle): GuardManifest {
  const files: Record<string, string> = {};
  for (const [key, data] of bundle.files) files[key] = sha256(data);
  return { v: 1, guardVersion: bundle.guardVersion, files };
}
