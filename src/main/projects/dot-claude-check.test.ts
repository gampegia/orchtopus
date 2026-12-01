import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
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

/** Creates the link, or returns false when this machine does not allow it. */
function link(type: 'junction' | 'dir'): boolean {
  try {
    symlinkSync(target, join(folder, '.claude'), type);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}

describe('checkDotClaudeFolder', () => {
  it('passes when .claude is missing', async () => {
    expect(await checkDotClaudeFolder(folder, 'repository')).toBeNull();
  });

  it('passes for a real folder', async () => {
    mkdirSync(join(folder, '.claude'));
    expect(await checkDotClaudeFolder(folder, 'repository')).toBeNull();
  });

  it('refuses a junction', async () => {
    if (!link('junction')) return;
    const text = await checkDotClaudeFolder(folder, 'repository');
    expect(text).toContain('.claude in the repository is a link (symlink or junction)');
    expect(text).toContain('Remove the link and create a normal .claude folder');
  });

  it('refuses a symlink', async () => {
    if (!link('dir')) return;
    const text = await checkDotClaudeFolder(folder, 'worktree');
    expect(text).toContain('.claude in the worktree is a link (symlink or junction)');
  });
});
