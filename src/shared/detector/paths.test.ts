import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nodeFs from 'node:fs';
import { win32 } from 'node:path';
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

    it('a junction in the worktree pointing at \\\\host\\share gives inside false, viaLink true, and the LinkFs stub records no realpath call', () => {
      const calls: string[] = [];
      const links: Record<string, string | null> = {
        'c:\\': null,
        'c:\\work': null,
        'c:\\work\\acme-app': null,
        'c:\\work\\acme-app\\share': '\\\\host\\share',
      };
      const key = (p: string): string => win32.normalize(p).toLowerCase();
      const stub: LinkFs & { realpath(path: string): string } = {
        lstat(p) {
          calls.push(`lstat ${p}`);
          const entry = links[key(p)];
          return entry === undefined ? null : { isSymbolicLink: () => entry !== null };
        },
        readlink(p) {
          calls.push(`readlink ${p}`);
          const entry = links[key(p)];
          if (typeof entry !== 'string') throw new Error('not a link');
          return entry;
        },
        realpath(p) {
          calls.push(`realpath ${p}`);
          return p;
        },
      };
      // The detector's realpath is node's; it reports into the same stub's record.
      const native = vi
        .spyOn(nodeFs.realpathSync, 'native')
        .mockImplementation((p) => stub.realpath(String(p)));

      const worktree = 'C:\\work\\acme-app';
      const facts = describePath(
        'share/report-export',
        worktree,
        worktree,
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
      expect(calls).toContain('readlink C:\\work\\acme-app\\share');
      expect(calls.filter((c) => c.startsWith('realpath'))).toEqual([]);
      expect(native).not.toHaveBeenCalled();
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
