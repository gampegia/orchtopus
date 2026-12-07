// Windows ACL tools for the secret folder (spec 5.1). Every system tool runs by its absolute path
// through the spawn registry.
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { spawnFile, type SpawnOutcome } from '../process/spawn';
import { systemRootDir } from '../system-root';

const ACL_TIMEOUT_MS = 15_000;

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

function system32Request(exe: string, args: readonly string[]) {
  const file = win32.join(systemRootDir(), 'System32', exe);
  return { file, args, cwd: win32.dirname(file), timeoutMs: ACL_TIMEOUT_MS };
}

function unwrapOutcome(exe: string, outcome: SpawnOutcome): string {
  switch (outcome.kind) {
    case 'exit':
      if (outcome.code === 0) return outcome.stdout;
      throw new Error(`${exe} exited with code ${String(outcome.code)}: ${outcome.stderr.trim()}`);
    case 'timeout':
      throw new Error(`${exe} timed out`);
    case 'not-found':
      throw new Error(`${exe} was not found`);
    case 'failed':
      throw outcome.error;
  }
}

async function runWhoami(args: readonly string[]): Promise<string> {
  return unwrapOutcome(
    'whoami.exe',
    await spawnFile('whoami', system32Request('whoami.exe', args)),
  );
}

async function runIcacls(args: readonly string[]): Promise<string> {
  return unwrapOutcome(
    'icacls.exe',
    await spawnFile('icacls', system32Request('icacls.exe', args)),
  );
}

/** The current user's SID from `whoami /user /fo csv /nh` (`"host\user","S-1-5-..."`). */
async function currentSid(): Promise<string> {
  const stdout = await runWhoami(['/user', '/fo', 'csv', '/nh']);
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
    await runIcacls([dir, '/save', out, '/q']);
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
      await runIcacls([dir, '/reset', '/q']);
    },
    grant: async (dir, sid) => {
      await runIcacls([dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/q']);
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
  await runIcacls([file, '/reset']);
  await runIcacls([file, '/inheritance:r', '/grant:r', `*${sid}:F`]);
}
