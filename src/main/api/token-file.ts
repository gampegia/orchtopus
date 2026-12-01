// The per-installation API token: 32 random bytes as hex in <data>\api-token, readable only by
// the current user (Windows ACL). The value is created once and replaced only by renewToken or
// when damaged.
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isBusy, renameWithRetry } from '../fs-atomic';
import { restrictToCurrentUser } from './acl';
import { TOKEN_PATTERN } from './auth';

async function readToken(file: string): Promise<string | null> {
  try {
    const text = (await readFile(file, 'utf8')).trim();
    return TOKEN_PATTERN.test(text) ? text : null;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Writes the token through a temp file that is created empty, restricted to the current user
 * and only then filled, so the token is never readable by others, not even for a moment.
 * The temp file must not exist yet ('wx'): a pre-created one could carry someone else's owner.
 */
async function writeToken(file: string, token = randomBytes(32).toString('hex')): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  // A random part, so a temp file a crashed process left behind never blocks a later write
  // (its pid may be reused).
  const temp = `${file}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temp, '', { flag: 'wx', mode: 0o600 });
  try {
    await restrictToCurrentUser(temp);
    // 'r+' overwrites in place and keeps the restricted DACL.
    await writeFile(temp, token, { encoding: 'utf8', flag: 'r+' });
    // A hook helper reading the token holds the file open for a moment, which blocks a rename.
    await renameWithRetry(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return token;
}

/** Removes `<file>.*.tmp` left behind when a process crashed before its rename. */
async function removeLeftoverTemps(file: string): Promise<void> {
  const dir = dirname(file);
  const prefix = `${basename(file)}.`;
  const names = await readdir(dir).catch(() => [] as string[]);
  const leftovers = names.filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'));
  await Promise.all(leftovers.map((name) => rm(join(dir, name), { force: true })));
}

/**
 * Returns the stored token, creating it on first use (or when the file is damaged). Runs once at
 * start. A copied or restored data folder may carry a wider ACL, so the stored token is written
 * again through a restricted temp file instead of restricting the file in place, which would
 * widen it to the folder's inherited ACL for a moment (see restrictToCurrentUser). If another
 * process keeps the file busy, the existing file stays as it is and `warn` says so, so the API
 * still starts.
 */
export async function ensureToken(
  file: string,
  warn: (message: string) => void = () => undefined,
): Promise<string> {
  await removeLeftoverTemps(file);
  const stored = await readToken(file);
  if (stored === null) return writeToken(file);
  try {
    return await writeToken(file, stored);
  } catch (error) {
    if (!isBusy(error)) throw error;
    warn(`Could not rewrite the API token file, kept the existing one: ${String(error)}`);
    return stored;
  }
}

/** Replaces the token with a new one. */
export function renewToken(file: string): Promise<string> {
  return writeToken(file);
}

/** Deletes the legacy token file; true when there was one. */
export async function removeLegacyTokenFile(file: string): Promise<boolean> {
  try {
    await rm(file);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return false;
    throw error;
  }
}
