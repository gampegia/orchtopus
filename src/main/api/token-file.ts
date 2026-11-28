// The per-installation API token: 32 random bytes as hex in <data>\api-token, readable only by
// the current user (Windows ACL). The value is created once and replaced only by renewToken or
// when damaged.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { renameWithRetry } from '../hooks/install';
import { TOKEN_PATTERN } from './auth';

const run = promisify(execFile);
/**
 * Absolute path of a Windows system tool. A PATH lookup could find GNU coreutils from Git for
 * Windows (a different whoami) or a planted exe, and libuv also searches the cwd first.
 */
function systemTool(name: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
}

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

/**
 * Returns the stored token, creating it on first use (or when the file is damaged). A copied or
 * restored data folder may carry a wider ACL, so the stored token is written again through a
 * restricted temp file instead of restricting the file in place, which would widen it to the
 * folder's inherited ACL for a moment (see restrictToCurrentUser).
 */
export async function ensureToken(file: string): Promise<string> {
  const stored = await readToken(file);
  return writeToken(file, stored ?? undefined);
}

/** Replaces the token with a new one. */
export function renewToken(file: string): Promise<string> {
  return writeToken(file);
}

/** The current user's SID from `whoami /user /fo csv /nh` (`"host\user","S-1-5-..."`). */
async function currentUserSid(): Promise<string> {
  const { stdout } = await run(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    windowsHide: true,
  });
  const sid = /"(S-1-[0-9-]+)"/.exec(stdout)?.[1];
  if (sid === undefined) throw new Error('could not read the current user SID');
  return sid;
}

/**
 * Leaves one ACE on the file: full control for the current user. No-op outside Windows, where
 * the file is created with mode 0600.
 *
 * `/inheritance:r /grant:r` alone keeps explicit ACEs of others: a copied file's, or the ones a
 * new file gets from the process token's default DACL (SYSTEM, Administrators) when its folder
 * has no inheritable ACEs. `/reset` first drops all explicit ACEs. Between the two calls the
 * file carries the folder's inherited ACL, so call this only on a file that holds no secret yet.
 */
export async function restrictToCurrentUser(file: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const sid = await currentUserSid();
  const icacls = systemTool('icacls.exe');
  await run(icacls, [file, '/reset'], { windowsHide: true });
  await run(icacls, [file, '/inheritance:r', '/grant:r', `*${sid}:F`], { windowsHide: true });
}
