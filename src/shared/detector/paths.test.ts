import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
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
});
