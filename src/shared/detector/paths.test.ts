import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkFs } from './links';
import { describePath, toWindowsPath } from './paths';
import { makeJunction, shortPathOf } from './test-helpers/fixtures';

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'orchtopus-paths-')));

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('toWindowsPath', () => {
  it('/c/Users/x, /cygdrive/c/Users/x and C:/Users/x all become C:\\Users\\x', () => {
    expect(toWindowsPath('/c/Users/x')).toBe('C:\\Users\\x');
    expect(toWindowsPath('/cygdrive/c/Users/x')).toBe('C:\\Users\\x');
    expect(toWindowsPath('C:/Users/x')).toBe('C:\\Users\\x');
    expect(toWindowsPath('/c')).toBe('C:\\');
    expect(toWindowsPath('sub/dir')).toBe('sub\\dir');
  });
});

describe('describePath', () => {
  it('Review Focus 4: a junction inside the worktree to a folder outside gives inside=false and viaLink=true', () => {
    const worktree = join(base, 'acme-app');
    const outside = join(base, 'acme-web');
    mkdirSync(worktree);
    mkdirSync(outside);
    makeJunction(outside, join(worktree, 'linked'));

    const facts = describePath('linked/build', worktree, worktree);
    expect(facts.resolved).toBe(join(worktree, 'linked', 'build'));
    expect(facts.real.toLowerCase()).toBe(join(outside, 'build').toLowerCase());
    expect(facts.inside).toBe(false);
    expect(facts.viaLink).toBe(true);

    const plain = describePath('src', worktree, worktree);
    expect(plain.inside).toBe(true);
    expect(plain.viaLink).toBe(false);
  });

  it('Review Focus 4: the 8.3 name of the worktree resolves to the long real path', (ctx) => {
    const worktree = join(base, 'acme-app-long-folder-name');
    mkdirSync(worktree);
    const short = shortPathOf(worktree);
    if (short === null) {
      const message = '8.3 names off on this volume: Review Focus 4 8.3 case not run';
      console.warn(message);
      ctx.skip(message);
      return;
    }
    const facts = describePath(`${short}\\dist`, 'C:\\', worktree);
    expect(facts.real.toLowerCase()).toBe(join(worktree, 'dist').toLowerCase());
    expect(facts.inside).toBe(true);
    expect(facts.viaLink).toBe(false);
  });

  it('I12: ~ is the home folder, never a folder named ~ in the worktree', () => {
    const worktree = join(base, 'image-resize');
    const home = join(base, 'home-demo');
    mkdirSync(worktree);
    mkdirSync(home);
    const facts = describePath('~/build', worktree, worktree, home);
    expect(facts.resolved).toBe(join(home, 'build'));
    expect(facts.inside).toBe(false);
    expect(describePath('~/build', worktree, worktree).inside).toBe(false);
    expect(describePath('~demo/build', worktree, worktree, home).inside).toBe(false);
    expect(describePath('~', worktree, worktree, home).resolved).toBe(home);
  });

  it('compares the worktree without case', () => {
    const worktree = join(base, 'docs-site');
    mkdirSync(worktree);
    expect(describePath('src', worktree, worktree.toUpperCase()).inside).toBe(true);
  });

  it('a target that does not exist is resolved on its longest existing parent', () => {
    const worktree = join(base, 'upload-fix');
    mkdirSync(join(worktree, 'src'), { recursive: true });
    const relative = describePath('src/not/there/yet', worktree, worktree);
    expect(relative.resolved).toBe(join(worktree, 'src', 'not', 'there', 'yet'));
    expect(relative.real.toLowerCase()).toBe(relative.resolved.toLowerCase());
    expect(relative.inside).toBe(true);
    expect(relative.viaLink).toBe(false);

    const parent = describePath('..', worktree, worktree);
    expect(parent.inside).toBe(false);
  });

  describe('D2: links to a network path', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const WORKTREE = 'C:\\work\\acme-app';
    const SHARE_LINK = { 'C:\\work\\acme-app\\share': '\\\\host\\share' };

    /**
     * A LinkFs stub over plain folders and links that also records realpath: node's realpath
     * (the one `realPathOf` uses) is spied to report into the same record.
     */
    function recordingStub(
      entries: Record<string, string | null | Error>,
    ): LinkFs & { calls: string[]; realpaths(): string[] } {
      const table = new Map<string, string | null | Error>(
        Object.entries({ 'C:\\': null, 'C:\\work': null, [WORKTREE]: null, ...entries }).map(
          ([k, v]) => [win32.normalize(k).toLowerCase(), v],
        ),
      );
      const calls: string[] = [];
      vi.spyOn(realpathSync, 'native').mockImplementation((p) => {
        calls.push(`realpath ${String(p)}`);
        return String(p);
      });
      return {
        calls,
        realpaths: () => calls.filter((c) => c.startsWith('realpath')),
        lstat(p) {
          calls.push(`lstat ${p}`);
          const entry = table.get(win32.normalize(p).toLowerCase());
          if (entry instanceof Error) throw entry;
          return entry === undefined ? null : { isSymbolicLink: () => entry !== null };
        },
        readlink(p) {
          calls.push(`readlink ${p}`);
          const entry = table.get(win32.normalize(p).toLowerCase());
          if (typeof entry !== 'string') throw new Error('not a link');
          return entry;
        },
      };
    }

    it('a junction in the worktree pointing at \\\\host\\share gives inside false, viaLink true, and the LinkFs stub records no realpath call', () => {
      const stub = recordingStub(SHARE_LINK);
      const facts = describePath(
        'share/report-export',
        WORKTREE,
        WORKTREE,
        undefined,
        undefined,
        stub,
      );

      expect(facts).toEqual({
        resolved: 'C:\\work\\acme-app\\share\\report-export',
        real: 'C:\\work\\acme-app\\share\\report-export',
        inside: false,
        viaLink: true,
      });
      expect(stub.calls).toContain('readlink C:\\work\\acme-app\\share');
      expect(stub.realpaths()).toEqual([]);
    });

    it('~/x walks the home folder with the same LinkFs', () => {
      const stub = recordingStub(SHARE_LINK);
      const facts = describePath('~/share/x', 'C:\\', WORKTREE, WORKTREE, undefined, stub);
      expect(facts).toMatchObject({ inside: false, viaLink: true });
      expect(stub.calls).toContain('readlink C:\\work\\acme-app\\share');
      expect(stub.realpaths()).toEqual([]);
    });

    it('the cache neither answers for a network link nor learns from it', () => {
      const stub = recordingStub(SHARE_LINK);
      const resolved = 'C:\\work\\acme-app\\share\\x';
      const cache = new Map([[resolved.toLowerCase(), 'C:\\work\\acme-app\\local\\x']]);
      const facts = describePath('share/x', WORKTREE, WORKTREE, undefined, cache, stub);
      expect(facts).toEqual({ resolved, real: resolved, inside: false, viaLink: true });
      expect([...cache.keys()]).toEqual([resolved.toLowerCase()]);
      expect(cache.get(resolved.toLowerCase())).toBe('C:\\work\\acme-app\\local\\x');
      const empty = new Map<string, string>();
      describePath('share/x', WORKTREE, WORKTREE, undefined, empty, stub);
      expect(empty.size).toBe(0);
      expect(stub.realpaths()).toEqual([]);
    });

    it('an lstat that fails other than "missing" ends the walk as an unreadable link, not as missing', () => {
      const denied = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      const stub = recordingStub({ 'C:\\work\\acme-app\\locked': denied });
      const facts = describePath('locked/x', WORKTREE, WORKTREE, undefined, undefined, stub);
      expect(facts).toMatchObject({ inside: false, viaLink: true });
      expect(stub.realpaths()).toEqual([]);
    });

    it('a real directory symlink to a network spelling that nothing resolves is never opened', (ctx) => {
      const worktree = join(base, 'docs-site-symlink');
      mkdirSync(worktree);
      const link = join(worktree, 'share');
      try {
        // Creating a symlink stores the target text only; nothing resolves or contacts it.
        symlinkSync('\\\\orchtopus-test.invalid\\share', link, 'dir');
      } catch (error) {
        const message = `symlinks cannot be created here (${String((error as NodeJS.ErrnoException).code)}): real-symlink D2 case not run`;
        console.warn(message);
        ctx.skip(message);
        return;
      }
      try {
        // Should the walk ever miss the link, the spy answers instead of opening the share.
        const native = vi.spyOn(realpathSync, 'native').mockImplementation((p) => String(p));
        const facts = describePath('share/report-export', worktree, worktree);
        expect(facts).toEqual({
          resolved: join(link, 'report-export'),
          real: join(link, 'report-export'),
          inside: false,
          viaLink: true,
        });
        expect(native).not.toHaveBeenCalled();
      } finally {
        // Removed at once (unlink does not follow it), so a killed worker leaves no link behind.
        rmSync(link, { force: true });
      }
    });

    it('a real directory junction to a local folder still resolves as today', () => {
      const worktree = join(base, 'i18n-de');
      const local = join(base, 'changelog');
      mkdirSync(worktree);
      mkdirSync(join(worktree, 'src'));
      mkdirSync(local);
      makeJunction(join(worktree, 'src'), join(worktree, 'inner'));
      makeJunction(local, join(worktree, 'linked'));

      const inner = describePath('inner/build', worktree, worktree);
      expect(inner.real.toLowerCase()).toBe(join(worktree, 'src', 'build').toLowerCase());
      expect(inner.inside).toBe(true);
      expect(inner.viaLink).toBe(true);

      const outside = describePath('linked/build', worktree, worktree);
      expect(outside.real.toLowerCase()).toBe(join(local, 'build').toLowerCase());
      expect(outside.inside).toBe(false);
      expect(outside.viaLink).toBe(true);
    });
  });
});
