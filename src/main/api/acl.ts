// Windows ACL tools for the secret folder (spec 5.1). Every system tool runs by its absolute path
// through `runTool` (Task 20 moves it onto the spawn registry).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { systemRootDir } from '../system-root';

const run = promisify(execFile);

export interface AclTools {
  currentSid(): Promise<string>;
  /** The folder's DACL as SDDL, for example `D:PAI(A;OICI;FA;;;S-1-5-21-...)`. */
  readSddl(dir: string): Promise<string>;
  /** Drops every explicit ACE (`icacls /reset`). */
  reset(dir: string): Promise<void>;
  /** Removes inherited ACEs and leaves one inheritable full-control ACE for `sid`. */
  grant(dir: string, sid: string): Promise<void>;
  /** Deletes the folder and everything in it. */
  remove(dir: string): Promise<void>;
}

/**
 * Runs a Windows system tool from System32 by its absolute path. A PATH lookup could find GNU
 * coreutils from Git for Windows (a different whoami) or a planted exe, and libuv also searches
 * the cwd first.
 */
export async function runTool(name: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run(join(systemRootDir(), 'System32', name), args, {
    windowsHide: true,
  });
  return stdout;
}

/** The current user's SID from `whoami /user /fo csv /nh` (`"host\user","S-1-5-..."`). */
async function currentSid(): Promise<string> {
  const stdout = await runTool('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
  const sid = /"(S-1-[0-9-]+)"/.exec(stdout)?.[1];
  if (sid === undefined) throw new Error('could not read the current user SID');
  return sid;
}

/**
 * `icacls <dir> /save <file>` writes UTF-16 text: the name on the first line, the SDDL of the
 * DACL on the second. The file holds no secret; it goes to the temp folder and is deleted.
 */
async function readSddl(dir: string): Promise<string> {
  const out = join(tmpdir(), `orchtopus-acl-${randomBytes(8).toString('hex')}.txt`);
  try {
    await runTool('icacls.exe', [dir, '/save', out, '/q']);
    const lines = (await readFile(out, 'utf16le')).replace(/^\u{FEFF}/u, '').split(/\r?\n/);
    const sddl = lines[1]?.trim() ?? '';
    if (!sddl.startsWith('D:')) throw new Error('could not read the folder ACL');
    return sddl;
  } finally {
    await rm(out, { force: true });
  }
}

export function defaultAclTools(): AclTools {
  return {
    currentSid,
    readSddl,
    reset: async (dir) => {
      await runTool('icacls.exe', [dir, '/reset', '/q']);
    },
    grant: async (dir, sid) => {
      await runTool('icacls.exe', [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/q']);
    },
    remove: (dir) => rm(dir, { recursive: true, force: true }),
  };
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
  const sid = await currentSid();
  await runTool('icacls.exe', [file, '/reset']);
  await runTool('icacls.exe', [file, '/inheritance:r', '/grant:r', `*${sid}:F`]);
}
