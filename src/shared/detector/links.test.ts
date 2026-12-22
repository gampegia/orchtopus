import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findLinkProblem,
  isLinkLike,
  isLocalDrivePath,
  NetworkLinkError,
  realpathLocal,
  type LinkFs,
} from './links';

/** Paths (lower case) whose real `lstatSync` fails with EPERM, as an access-denied part would. */
const deniedLstat = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((path: string, options?: object) => {
    if (deniedLstat.has(path.toLowerCase())) {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    }
    return real.lstatSync(path, options);
  }) as typeof real.lstatSync;
  return { ...real, default: { ...real, lstatSync }, lstatSync };
});

/** Only where the walk stopped, for the tests that do not ask why. */
const findNetworkLink = (path: string, fs?: LinkFs): string | null =>
  findLinkProblem(path, fs)?.path ?? null;

/** A fake file system: a string is the target of a link, null is a plain folder. */
function fakeFs(entries: Record<string, string | null>): LinkFs {
  const key = (p: string): string => win32.normalize(p).replace(/\\$/, '').toLowerCase();
  const table = new Map(Object.entries(entries).map(([p, v]) => [key(p), v]));
  return {
    lstat(p) {
      const entry = table.get(key(p));
      if (entry === undefined) return null;
      return { isSymbolicLink: () => entry !== null };
    },
    readlink(p) {
      const entry = table.get(key(p));
      if (typeof entry !== 'string') throw new Error('not a link');
      return entry;
    },
  };
}

describe('isLocalDrivePath', () => {
  it.each(['C:\\x', 'c:/x', 'D:\\', '\\\\?\\C:\\x', '\\??\\C:\\x'])('accepts %s', (path) => {
    expect(isLocalDrivePath(path)).toBe(true);
  });

  it.each([
    '\\\\host\\share\\x',
    '\\\\?\\UNC\\host\\share',
    '\\\\.\\pipe\\x',
    '\\\\?\\Volume{1}\\x',
    'C:x',
    'C:',
    'x\\y',
    '',
  ])('refuses %j', (path) => {
    expect(isLocalDrivePath(path)).toBe(false);
  });
});

describe('the link walk with a fake file system', () => {
  const base = { 'C:\\': null, 'C:\\work': null };

  it('accepts a plain folder', () => {
    const fs = fakeFs({ ...base, 'C:\\work\\acme-app': null });
    expect(findNetworkLink('C:\\work\\acme-app', fs)).toBeNull();
  });

  it('accepts a missing path (nothing to resolve)', () => {
    expect(findNetworkLink('C:\\nowhere\\acme-app', fakeFs({}))).toBeNull();
    expect(findNetworkLink('C:\\work\\missing\\deep', fakeFs(base))).toBeNull();
  });

  it('refuses a link whose target is \\\\host\\share\\x', () => {
    const fs = fakeFs({ ...base, 'C:\\work\\link': '\\\\host\\share\\x' });
    expect(findNetworkLink('C:\\work\\link', fs)).toBe('C:\\work\\link');
  });

  it('refuses \\\\?\\UNC\\host\\share and \\\\.\\pipe\\x', () => {
    for (const target of ['\\\\?\\UNC\\host\\share', '\\??\\UNC\\host\\share', '\\\\.\\pipe\\x']) {
      const fs = fakeFs({ ...base, 'C:\\work\\link': target });
      expect(findNetworkLink('C:\\work\\link', fs), target).toBe('C:\\work\\link');
    }
  });

  it('accepts a link to \\\\?\\C:\\x', () => {
    for (const target of ['\\\\?\\C:\\x', '\\??\\C:\\x']) {
      const fs = fakeFs({ ...base, 'C:\\work\\link': target, 'C:\\x': null });
      expect(findNetworkLink('C:\\work\\link', fs), target).toBeNull();
    }
  });

  it('follows a relative link that stays on the drive', () => {
    const fs = fakeFs({
      ...base,
      'C:\\work\\link': '..\\other',
      'C:\\other': null,
      'C:\\other\\deep': null,
    });
    expect(findNetworkLink('C:\\work\\link\\deep', fs)).toBeNull();
  });

  it('follows a chain on the drive and refuses a network link at its end', () => {
    const chain = { ...base, 'C:\\work\\a': 'C:\\work\\b', 'C:\\work\\b': 'C:\\work\\c' };
    expect(findNetworkLink('C:\\work\\a', fakeFs({ ...chain, 'C:\\work\\c': null }))).toBeNull();
    const toShare = { ...chain, 'C:\\work\\c': '\\\\host\\share' };
    expect(findNetworkLink('C:\\work\\a', fakeFs(toShare))).toBe('C:\\work\\c');
  });

  it('refuses a network link above the last segment', () => {
    const fs = fakeFs({ ...base, 'C:\\work\\link': '\\\\host\\share\\x' });
    expect(findNetworkLink('C:\\work\\link\\deep\\file.txt', fs)).toBe('C:\\work\\link');
  });

  it('refuses a link that cannot be read', () => {
    const fs: LinkFs = {
      lstat: () => ({ isSymbolicLink: () => true }),
      readlink: () => {
        throw new Error('EPERM');
      },
    };
    expect(findNetworkLink('C:\\work\\link', fs)).toBe('C:\\work');
  });

  it('refuses a component whose lstat fails other than "missing" (EPERM, EACCES, EBUSY)', () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const fs: LinkFs = {
        lstat(p) {
          if (win32.normalize(p).toLowerCase() === 'c:\\work\\locked') {
            throw Object.assign(new Error(code), { code });
          }
          return { isSymbolicLink: () => false };
        },
        readlink: () => {
          throw new Error('not a link');
        },
      };
      expect(findNetworkLink('C:\\work\\locked\\deep', fs), code).toBe('C:\\work\\locked');
    }
  });

  it('refuses a chain of more than 40 hops, and a cycle', () => {
    const entries: Record<string, string | null> = { 'C:\\': null };
    for (let i = 0; i < 45; i += 1) entries[`C:\\l${String(i)}`] = `C:\\l${String(i + 1)}`;
    entries['C:\\l45'] = null;
    expect(findNetworkLink('C:\\l0', fakeFs(entries))).toMatch(/^C:\\l\d+$/);
    const cycle = fakeFs({ 'C:\\a': 'C:\\b', 'C:\\b': 'C:\\a' });
    expect(findNetworkLink('C:\\a', cycle)).not.toBeNull();
  });

  it('accepts a chain of exactly 40 hops', () => {
    const entries: Record<string, string | null> = {};
    for (let i = 0; i < 40; i += 1) entries[`C:\\l${String(i)}`] = `C:\\l${String(i + 1)}`;
    entries['C:\\l40'] = null;
    expect(findNetworkLink('C:\\l0', fakeFs(entries))).toBeNull();
  });

  it('returns a path that is not a drive path as it is', () => {
    expect(findNetworkLink('\\\\host\\share\\x', fakeFs({}))).toBe('\\\\host\\share\\x');
  });

  it.each(['\\\\?\\UNC\\host\\share\\x', '\\??\\UNC\\host\\share\\x', '\\\\?\\Volume{1}\\x'])(
    'returns the prefixed non-drive input %s as it is, not as a relative path',
    (path) => {
      expect(findNetworkLink(path, fakeFs({}))).toBe(path);
      const realpath = vi.fn((p: string) => p);
      expect(() => realpathLocal(path, { fs: fakeFs({}), realpath })).toThrow(NetworkLinkError);
      expect(realpath).not.toHaveBeenCalled();
    },
  );

  it('isLinkLike reads the path itself', () => {
    const fs = fakeFs({ ...base, 'C:\\work\\link': 'C:\\x', 'C:\\work\\dir': null });
    expect(isLinkLike('C:\\work\\link', fs)).toBe(true);
    expect(isLinkLike('C:\\work\\dir', fs)).toBe(false);
    expect(isLinkLike('C:\\work\\missing', fs)).toBe(false);
  });
});

describe('findLinkProblem', () => {
  const base = { 'C:\\': null, 'C:\\work': null };

  it('a link to a share is network; a part that cannot be read or followed is unreadable', () => {
    const share = fakeFs({ ...base, 'C:\\work\\link': '\\\\host\\share' });
    expect(findLinkProblem('C:\\work\\link\\x', share)).toEqual({
      path: 'C:\\work\\link',
      kind: 'network',
    });
    expect(findLinkProblem('\\\\host\\share\\x', fakeFs({}))).toEqual({
      path: '\\\\host\\share\\x',
      kind: 'network',
    });
    const denied: LinkFs = {
      lstat: (p) => {
        if (p.toLowerCase() === 'c:\\work')
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return { isSymbolicLink: () => false };
      },
      readlink: () => {
        throw new Error('not a link');
      },
    };
    expect(findLinkProblem('C:\\work\\x', denied)).toEqual({
      path: 'C:\\work',
      kind: 'unreadable',
    });
    const unreadableLink: LinkFs = {
      lstat: () => ({ isSymbolicLink: () => true }),
      readlink: () => {
        throw new Error('EPERM');
      },
    };
    expect(findLinkProblem('C:\\work\\x', unreadableLink)?.kind).toBe('unreadable');
    const cycle = fakeFs({ 'C:\\a': 'C:\\b', 'C:\\b': 'C:\\a' });
    expect(findLinkProblem('C:\\a', cycle)?.kind).toBe('unreadable');
    expect(findLinkProblem('C:\\work', fakeFs(base))).toBeNull();
  });

  it('realpathLocal names an unreadable part as unreadable, not as a network link', () => {
    const denied: LinkFs = {
      lstat: (p) => {
        if (p.toLowerCase() === 'c:\\work')
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return { isSymbolicLink: () => false };
      },
      readlink: () => {
        throw new Error('not a link');
      },
    };
    const realpath = vi.fn((p: string) => p);
    try {
      realpathLocal('C:\\work\\x', { fs: denied, realpath });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(NetworkLinkError);
      expect((error as NetworkLinkError).kind).toBe('unreadable');
      expect((error as NetworkLinkError).message).toBe('A part of the path could not be read.');
    }
    expect(realpath).not.toHaveBeenCalled();
    const share = fakeFs({ ...base, 'C:\\work\\link': '\\\\host\\share' });
    expect(() => realpathLocal('C:\\work\\link', { fs: share, realpath })).toThrow(
      'The path leads to a network location over a link.',
    );
  });
});

describe('realpathLocal', () => {
  it('realpathLocal does not call realpath for a refused path', () => {
    const fs = fakeFs({ 'C:\\work': null, 'C:\\work\\link': '\\\\host\\share\\x' });
    const realpath = vi.fn((p: string) => p);
    expect(() => realpathLocal('C:\\work\\link', { fs, realpath })).toThrow(NetworkLinkError);
    expect(realpath).not.toHaveBeenCalled();
  });

  it('names the offending link', () => {
    const fs = fakeFs({ 'C:\\work': null, 'C:\\work\\link': '\\\\host\\share\\x' });
    try {
      realpathLocal('C:\\work\\link\\deep', { fs, realpath: (p) => p });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(NetworkLinkError);
      expect((error as NetworkLinkError).link).toBe('C:\\work\\link');
    }
  });

  it('returns the realpath of a local path', () => {
    const fs = fakeFs({ 'C:\\work': null });
    expect(realpathLocal('C:\\work', { fs, realpath: () => 'C:\\Work' })).toBe('C:\\Work');
  });

  it('refuses a realpath that is not a drive path', () => {
    const fs = fakeFs({ 'C:\\work': null });
    expect(() => realpathLocal('C:\\work', { fs, realpath: () => '\\\\host\\share' })).toThrow(
      NetworkLinkError,
    );
  });
});

describe.runIf(process.platform === 'win32')('with real junctions on Windows', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'orchtopus-links-')));
    dirs.push(dir);
    return dir;
  }

  it('isLinkLike is true for a junction and false for a folder', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'target'));
    symlinkSync(join(dir, 'target'), join(dir, 'junction'), 'junction');
    expect(isLinkLike(join(dir, 'junction'))).toBe(true);
    expect(isLinkLike(join(dir, 'target'))).toBe(false);
    expect(isLinkLike(join(dir, 'missing'))).toBe(false);
  });

  it('a missing path and a path below a file still count as missing', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'note.txt'), 'x');
    expect(findNetworkLink(join(dir, 'missing', 'deep'))).toBeNull();
    expect(findNetworkLink(join(dir, 'note.txt', 'deep'))).toBeNull();
  });

  it('a real lstat that fails with EPERM ends the walk on that part as unreadable', () => {
    const dir = tempDir();
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    deniedLstat.add(locked.toLowerCase());
    try {
      expect(findNetworkLink(join(locked, 'x'))).toBe(locked);
      expect(findLinkProblem(join(locked, 'x'))).toEqual({ path: locked, kind: 'unreadable' });
    } finally {
      deniedLstat.clear();
    }
  });

  it('accepts a junction to a local folder', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'target'));
    writeFileSync(join(dir, 'target', 'note.txt'), 'x');
    symlinkSync(join(dir, 'target'), join(dir, 'junction'), 'junction');
    expect(findNetworkLink(join(dir, 'junction'))).toBeNull();
    expect(findNetworkLink(join(dir, 'junction', 'note.txt'))).toBeNull();
    expect(realpathLocal(join(dir, 'junction'))).toBe(join(dir, 'target'));
    expect(findNetworkLink(dir)).toBeNull();
  });
});
