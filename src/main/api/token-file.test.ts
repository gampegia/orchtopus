import { execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import { ensureToken, renewToken, restrictToCurrentUser } from './token-file';

/** ACEs of each file at the moment non-empty data was written to it through fs/promises. */
const aclAtWrite = vi.hoisted(() => new Map<string, string[]>());
/** Runs once right before the next rename through fs/promises, then clears itself. */
const beforeRename = vi.hoisted(() => ({ run: null as ((to: string) => void) | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const [path, data] = args;
      if (
        process.platform === 'win32' &&
        typeof path === 'string' &&
        typeof data === 'string' &&
        data.length > 0
      ) {
        // A file that does not exist yet gets the folder's inherited ACL on creation.
        aclAtWrite.set(path, existsSync(path) ? acesOf(path) : ['(missing: inherited ACL)']);
      }
      return actual.writeFile(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const hook = beforeRename.run;
      beforeRename.run = null;
      hook?.(String(args[1]));
      return actual.rename(...args);
    },
  };
});

let temp: TempDir;

const icaclsExe = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe');

/** The ACEs icacls lists for a file. */
function acesOf(file: string): string[] {
  const output = execFileSync(icaclsExe, [file], { encoding: 'utf8' });
  // icacls prints "<path> <ace>" and then one indented ACE per line; the summary line
  // after a blank line has no "(".
  return output
    .replace(file, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /:\(/.test(line));
}

/** Adds an explicit (not inherited) ACE that lets Everyone read the file. */
function grantEveryoneRead(file: string): void {
  execFileSync(icaclsExe, [file, '/grant', '*S-1-1-0:R'], { encoding: 'utf8' });
}

/**
 * Makes a folder whose only ACE is the current user's and is not inheritable. New files in it
 * get the process token's default DACL as explicit ACEs (SYSTEM and Administrators too), as in
 * the temp folder of a CI runner.
 */
function folderWithoutInheritableAces(dir: string): void {
  mkdirSync(dir);
  const whoami = join(icaclsExe, '..', 'whoami.exe');
  const csv = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
  const sid = /"(S-1-[0-9-]+)"/.exec(csv)?.[1] ?? '';
  execFileSync(icaclsExe, [dir, '/inheritance:r', '/grant:r', `*${sid}:F`], { encoding: 'utf8' });
}

beforeEach(() => {
  temp = makeTempDir();
  aclAtWrite.clear();
  beforeRename.run = null;
});

afterEach(() => {
  temp.remove();
});

describe('token file', () => {
  it('creates a 64-hex token once and returns the same on the next call', async () => {
    const file = temp.file('api-token');
    const first = await ensureToken(file);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(file, 'utf8')).toBe(first);
    expect(await ensureToken(file)).toBe(first);
  });

  it('replaces a damaged token file', async () => {
    const file = temp.file('api-token');
    writeFileSync(file, 'not a token');
    const token = await ensureToken(file);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(file, 'utf8')).toBe(token);
  });

  it('renew writes a different token', async () => {
    const file = temp.file('api-token');
    const first = await ensureToken(file);
    const renewed = await renewToken(file);
    expect(renewed).toMatch(/^[0-9a-f]{64}$/);
    expect(renewed).not.toBe(first);
    expect(readFileSync(file, 'utf8')).toBe(renewed);
    expect(await ensureToken(file)).toBe(renewed);
  });

  it('renews past a temp file a crashed process left behind, and leaves it untouched', async () => {
    const file = temp.file('api-token');
    const leftover = `${file}.${String(process.pid)}.tmp`;
    writeFileSync(leftover, 'leftover');
    const token = await renewToken(file);
    expect(readFileSync(file, 'utf8')).toBe(token);
    expect(readFileSync(leftover, 'utf8')).toBe('leftover');
  });

  it.runIf(process.platform === 'win32')(
    'restricts an existing token file to the current user (copied or restored data folder)',
    async () => {
      const file = temp.file('api-token');
      const token = 'a'.repeat(64);
      writeFileSync(file, token);
      expect(acesOf(file).length).toBeGreaterThan(1);
      expect(await ensureToken(file)).toBe(token);
      const aces = acesOf(file);
      expect(aces).toHaveLength(1);
      expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'restricts the temp file to the current user before the token is written',
    async () => {
      const file = temp.file('api-token');
      await renewToken(file);
      const temps = [...aclAtWrite.keys()].filter((path) => path.startsWith(`${file}.`));
      expect(temps).toHaveLength(1);
      const aces = aclAtWrite.get(temps[0] ?? '') ?? [];
      expect(aces).toHaveLength(1);
      expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
      expect(acesOf(file)).toHaveLength(1);
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'restrictToCurrentUser leaves one ACE for the current user',
    async () => {
      const file = temp.file('probe');
      writeFileSync(file, 'x');
      await restrictToCurrentUser(file);
      const aces = acesOf(file);
      expect(aces).toHaveLength(1);
      expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
      expect(aces[0]).toContain('(F)');
    },
  );

  it.runIf(process.platform === 'win32')(
    'restrictToCurrentUser removes explicit ACEs of other users',
    async () => {
      const file = temp.file('probe');
      writeFileSync(file, 'x');
      grantEveryoneRead(file);
      await restrictToCurrentUser(file);
      const aces = acesOf(file);
      expect(aces).toHaveLength(1);
      expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'restrictToCurrentUser removes the default-DACL ACEs a file gets in a folder without inheritable ACEs',
    async () => {
      const dir = temp.file('no-inherit');
      folderWithoutInheritableAces(dir);
      const file = join(dir, 'probe');
      writeFileSync(file, 'x');
      expect(acesOf(file).length).toBeGreaterThan(1);
      await restrictToCurrentUser(file);
      const aces = acesOf(file);
      expect(aces).toHaveLength(1);
      expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'restricts an existing token file with explicit ACEs without exposing it in between',
    async () => {
      const file = temp.file('api-token');
      const token = 'b'.repeat(64);
      writeFileSync(file, token);
      grantEveryoneRead(file);
      expect(await ensureToken(file)).toBe(token);
      // The stored token is written again through a temp file that is restricted while empty.
      const temps = [...aclAtWrite.keys()].filter((path) => path.startsWith(`${file}.`));
      expect(temps).toHaveLength(1);
      expect(aclAtWrite.get(temps[0] ?? '')).toHaveLength(1);
      expect(readFileSync(file, 'utf8')).toBe(token);
      const aces = acesOf(file);
      expect(aces).toHaveLength(1);
      expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'returns the stored token while a hook helper holds the file open for a moment',
    async () => {
      const file = temp.file('api-token');
      const token = 'c'.repeat(64);
      writeFileSync(file, token);
      // An open handle blocks a rename onto the file on Windows (EPERM). It is opened right
      // before the rename and closed shortly after.
      let release: NodeJS.Timeout | undefined;
      let fd: number | undefined;
      beforeRename.run = (to) => {
        const opened = openSync(to, 'r');
        fd = opened;
        release = setTimeout(() => {
          closeSync(opened);
          fd = undefined;
        }, 100);
      };
      try {
        expect(await ensureToken(file)).toBe(token);
      } finally {
        clearTimeout(release);
        if (fd !== undefined) closeSync(fd);
      }
      expect(readFileSync(file, 'utf8')).toBe(token);
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'keeps the existing token file and warns when the rename stays blocked',
    async () => {
      const file = temp.file('api-token');
      const token = 'd'.repeat(64);
      writeFileSync(file, token);
      let fd: number | undefined;
      beforeRename.run = (to) => {
        fd = openSync(to, 'r');
      };
      const warn = vi.fn<(message: string) => void>();
      try {
        expect(await ensureToken(file, warn)).toBe(token);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(readFileSync(file, 'utf8')).toBe(token);
      expect(readdirSync(temp.dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    },
    30_000,
  );

  it('removes temp files a crashed process left behind on start', async () => {
    const file = temp.file('api-token');
    writeFileSync(`${file}.1234.0123456789abcdef.tmp`, 'e'.repeat(64));
    writeFileSync(temp.file('other.tmp'), 'keep');
    const token = await ensureToken(file);
    expect(readFileSync(file, 'utf8')).toBe(token);
    expect(readdirSync(temp.dir).sort()).toEqual(['api-token', 'other.tmp']);
  });

  it.runIf(process.platform === 'win32')(
    'restrictToCurrentUser ignores whoami and icacls found earlier on PATH',
    async () => {
      // Fakes that fail like GNU whoami from Git for Windows: hostname.exe run with these
      // arguments prints no SID and exits with an error. It is small, so copying stays fast.
      const fakeBin = temp.file('fake-bin');
      mkdirSync(fakeBin);
      const hostnameExe = join(icaclsExe, '..', 'hostname.exe');
      copyFileSync(hostnameExe, join(fakeBin, 'whoami.exe'));
      copyFileSync(hostnameExe, join(fakeBin, 'icacls.exe'));
      const file = temp.file('probe');
      writeFileSync(file, 'x');
      const originalPath = process.env['PATH'];
      process.env['PATH'] = `${fakeBin}${delimiter}${originalPath ?? ''}`;
      try {
        await restrictToCurrentUser(file);
      } finally {
        process.env['PATH'] = originalPath;
      }
      const aces = acesOf(file);
      expect(aces).toHaveLength(1);
      expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
    },
    30_000,
  );
});
