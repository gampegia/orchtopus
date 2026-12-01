// What worktrees.ts sends to git for fetch and for branch names, with git itself mocked.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitModule from './git';
import { checkNewWorktree, resolveBase } from './worktrees';

vi.mock('./git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git')>();
  return { ...actual, runGit: vi.fn(), gitOut: vi.fn() };
});

const run = vi.mocked(gitModule.runGit);
const out = vi.mocked(gitModule.gitOut);
const ROOT = 'C:/work/acme-app';
const ok = { code: 0, stdout: '', stderr: '' };

beforeEach(() => {
  run.mockReset();
  out.mockReset();
  run.mockResolvedValue(ok);
  out.mockResolvedValue(null);
});

describe('resolveBase arguments', () => {
  it('fetch is run as git fetch --no-tags -- <remote> <branch>', async () => {
    const res = await resolveBase(ROOT, 'origin', 'main', false);
    expect(run.mock.calls[0]?.[0]).toEqual(['fetch', '--no-tags', '--', 'origin', 'main']);
    expect(res).toEqual({ base: 'origin/main', fetchFailed: false });
  });

  it('a remote starting with a dash is refused without calling git', async () => {
    const res = await resolveBase(ROOT, '--upload-pack=x', 'main', false);
    expect(res.fetchFailed).toBe(true);
    expect(res.base).toBe('');
    expect(res.message).toMatch(/dash/);
    expect(res.message).not.toContain('upload-pack');
    expect(run).not.toHaveBeenCalled();
    expect(out).not.toHaveBeenCalled();
  });

  it('a default branch starting with a dash is refused also for a local base', async () => {
    for (const [remote, useLocal] of [
      ['origin', true],
      ['origin', false],
      [null, true],
    ] as const) {
      const res = await resolveBase(ROOT, remote, '-x', useLocal);
      expect(res.fetchFailed).toBe(true);
      expect(res.base).toBe('');
      expect(res.message).toMatch(/dash/);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('a remote with a dash is refused also for a local base', async () => {
    const res = await resolveBase(ROOT, '-u', 'main', true);
    expect(res.fetchFailed).toBe(true);
    expect(res.message).toMatch(/dash/);
    expect(run).not.toHaveBeenCalled();
  });

  it('a local base without a remote still works', async () => {
    expect(await resolveBase(ROOT, null, 'main', true)).toEqual({
      base: 'main',
      fetchFailed: false,
    });
  });
});

describe('checkNewWorktree arguments', () => {
  it('checkNewWorktree refuses a branch starting with a dash', async () => {
    const text = await checkNewWorktree(ROOT, 'upload-fix', '-x');
    expect(text).toBe('The branch name must not start with a dash.');
    expect(run).not.toHaveBeenCalled();
  });
});
