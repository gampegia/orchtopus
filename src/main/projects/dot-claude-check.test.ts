import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import { skipUnlessLinksAllowed } from '../test-helpers/links';
import { checkDotClaudeFolder } from './dot-claude-check';

let temp: TempDir;
let folder: string;
let target: string;

beforeEach(() => {
  temp = makeTempDir();
  folder = join(temp.dir, 'acme-app');
  target = join(temp.dir, 'elsewhere');
  mkdirSync(folder, { recursive: true });
  mkdirSync(target, { recursive: true });
});

afterEach(() => {
  temp.remove();
});

describe('checkDotClaudeFolder', () => {
  it('passes when .claude is missing', async () => {
    expect(await checkDotClaudeFolder(folder, 'repository')).toBeNull();
  });

  it('passes for a real folder', async () => {
    mkdirSync(join(folder, '.claude'));
    expect(await checkDotClaudeFolder(folder, 'repository')).toBeNull();
  });

  it('refuses a junction', async (ctx) => {
    skipUnlessLinksAllowed(ctx, temp.dir, 'junction');
    symlinkSync(target, join(folder, '.claude'), 'junction');
    const text = await checkDotClaudeFolder(folder, 'repository');
    expect(text).toContain('.claude in the repository is a link (symlink or junction)');
    expect(text).toContain('Remove the link and create a normal .claude folder');
  });

  it('refuses a symlink', async (ctx) => {
    skipUnlessLinksAllowed(ctx, temp.dir, 'dir');
    symlinkSync(target, join(folder, '.claude'), 'dir');
    const text = await checkDotClaudeFolder(folder, 'worktree');
    expect(text).toContain('.claude in the worktree is a link (symlink or junction)');
  });
});
