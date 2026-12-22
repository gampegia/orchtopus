// What worktrees.ts sends to git for fetch and for branch names, with git itself mocked.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as links from '../paths/links';
import * as gitModule from './git';
import { checkNewWorktree, copyIntoWorktree, resolveBase } from './worktrees';

// The real link walk by default; a test replaces one result to stand in for a network link.
vi.mock('../paths/links', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../paths/links')>();
  return { ...actual, realpathLocal: vi.fn(actual.realpathLocal) };
});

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
  it('fetch is run as git fetch --no-tags --no-recurse-submodules -- <remote> <branch>', async () => {
    const res = await resolveBase(ROOT, 'origin', 'main', false);
    expect(run.mock.calls[0]?.[0]).toEqual([
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--',
      'origin',
      'main',
    ]);
    expect(res).toEqual({ base: 'origin/main', fetchFailed: false });
  });

  it('a remote starting with a dash is refused without calling git', async () => {
    const res = await resolveBase(ROOT, '--upload-pack=x', 'main', false);
    expect(res.fetchFailed).toBe(true);
    expect(res.base).toBe('');
    expect(res.message).toBe('The remote name must not start with a dash.');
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
      expect(res.message).toBe('The branch name must not start with a dash.');
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('a remote with a dash is refused also for a local base', async () => {
    const res = await resolveBase(ROOT, '-u', 'main', true);
    expect(res.fetchFailed).toBe(true);
    expect(res.message).toBe('The remote name must not start with a dash.');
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

describe('copyIntoWorktree and network links', () => {
  const walk = vi.mocked(links.realpathLocal);

  it('a project folder behind a network link fails with a plain text', async () => {
    walk.mockImplementationOnce((path) => {
      throw new links.NetworkLinkError(path);
    });
    await expect(copyIntoWorktree(ROOT, 'C:/work/wt', ['.env'])).rejects.toThrow(
      'The project folder leads to a network location over a link, so no files were copied.',
    );
  });

  it('a project folder with a part that cannot be read fails with its own text', async () => {
    walk.mockImplementationOnce((path) => {
      throw new links.NetworkLinkError(path, 'unreadable');
    });
    await expect(copyIntoWorktree(ROOT, 'C:/work/wt', ['.env'])).rejects.toThrow(
      'The project folder, or a folder above it, could not be read, so no files were copied.',
    );
  });

  it('an entry behind a network link is refused, a missing one is missing', async () => {
    walk.mockImplementation((path) => {
      if (path.endsWith('linked')) throw new links.NetworkLinkError(path);
      if (path.endsWith('gone')) {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      }
      return ROOT;
    });
    try {
      expect(await copyIntoWorktree(ROOT, 'C:/work/wt', ['linked', 'gone'])).toEqual({
        copied: [],
        missing: ['gone'],
        refused: ['linked'],
      });
    } finally {
      walk.mockReset();
    }
  });
});
