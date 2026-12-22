import { mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTempRepo, git, type TempRepo } from '../test-helpers/temp-repo';
import * as links from '../paths/links';
import { inspectRepo, samePath } from './repo-info';

// The real link walk by default; a test replaces one result to stand in for a network link.
vi.mock('../paths/links', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../paths/links')>();
  return {
    ...actual,
    findNetworkLink: vi.fn(actual.findNetworkLink),
    findLinkProblem: vi.fn(actual.findLinkProblem),
    realpathLocal: vi.fn(actual.realpathLocal),
  };
});

let repos: TempRepo[] = [];

afterEach(async () => {
  await Promise.all(repos.map((r) => r.cleanup()));
  repos = [];
});

async function repo(opts?: Parameters<typeof createTempRepo>[0]): Promise<TempRepo> {
  const r = await createTempRepo(opts);
  repos.push(r);
  return r;
}

const same = (a: string, b: string): boolean =>
  resolve(a).toLowerCase() === resolve(b).toLowerCase();

describe('inspectRepo', () => {
  it('detects default branch from origin/HEAD', async () => {
    const r = await repo({ withRemote: true });
    git(r.root, ['checkout', '--quiet', '-b', 'feature']);
    const info = await inspectRepo(r.root);
    expect(info).toMatchObject({
      ok: true,
      defaultBranch: 'main',
      currentBranch: 'feature',
      provider: null,
    });
    if (!info.ok) throw new Error('expected ok');
    expect(same(info.root, r.root)).toBe(true);
    expect(info.remotes).toEqual([{ name: 'origin', url: r.remote }]);
  });

  it('falls back to the current branch without a remote', async () => {
    const r = await repo();
    git(r.root, ['checkout', '--quiet', '-b', 'develop']);
    const info = await inspectRepo(r.root);
    expect(info).toMatchObject({ ok: true, defaultBranch: 'develop', remotes: [] });
  });

  it('refuses a folder that is not a repository', async () => {
    const r = await repo();
    const outside = resolve(r.root, '..', 'plain');
    mkdirSync(outside);
    expect(await inspectRepo(outside)).toMatchObject({ ok: false, reason: 'not-a-repo' });
    expect(await inspectRepo(join(outside, 'missing'))).toMatchObject({
      ok: false,
      reason: 'not-a-repo',
    });
  });

  it('refuses a subfolder as not-top-level', async () => {
    const r = await repo();
    const sub = join(r.root, 'src');
    mkdirSync(sub);
    expect(await inspectRepo(sub)).toMatchObject({ ok: false, reason: 'not-top-level' });
  });

  it('refuses a linked worktree', async () => {
    const r = await repo();
    const wt = resolve(r.root, '..', 'linked');
    git(r.root, ['worktree', 'add', '--quiet', '-b', 'linked', wt]);
    expect(await inspectRepo(wt)).toMatchObject({ ok: false, reason: 'is-worktree' });
  });

  it('refuses a bare repository', async () => {
    const r = await repo({ withRemote: true });
    if (r.remote === null) throw new Error('expected remote');
    expect(await inspectRepo(r.remote)).toMatchObject({ ok: false, reason: 'is-bare' });
  });

  it('stores remotes stripped', async () => {
    const r = await repo();
    git(r.root, [
      'remote',
      'add',
      'origin',
      'https://x-access-token:FAKE_TOKEN@github.com/acme/acme-app.git',
    ]);
    git(r.root, [
      'remote',
      'add',
      'mirror',
      'https://user:FAKE_TOKEN@gitlab.com/acme/acme-app.git?private_token=FAKE_TOKEN',
    ]);
    const info = await inspectRepo(r.root);
    expect(JSON.stringify(info)).not.toContain('FAKE_TOKEN');
    expect(info).toMatchObject({
      ok: true,
      provider: 'github',
      remotes: [
        { name: 'mirror', url: 'https://gitlab.com/acme/acme-app.git' },
        { name: 'origin', url: 'https://github.com/acme/acme-app.git' },
      ],
    });
  });

  it('a remote whose name starts with a dash is left out of remotes', async () => {
    const r = await repo();
    git(r.root, ['remote', 'add', 'origin', 'https://github.com/acme/acme-app.git']);
    // `git remote add` refuses the name; a config entry (or a session) can still make one.
    git(r.root, ['config', 'remote.-x.url', 'https://github.com/acme/acme-web.git']);
    expect(git(r.root, ['remote']).split(/\r?\n/)).toContain('-x');
    const info = await inspectRepo(r.root);
    if (!info.ok) throw new Error('expected ok');
    expect(info.remotes.map((remote) => remote.name)).toEqual(['origin']);
  });

  it('detects gitlab from the origin host', async () => {
    const r = await repo();
    git(r.root, ['remote', 'add', 'origin', 'git@gitlab.example.test:acme/acme-web.git']);
    expect(await inspectRepo(r.root)).toMatchObject({ ok: true, provider: 'gitlab' });
  });

  it('works on a repository path with a space', async () => {
    const r = await repo({ dirName: 'acme app é', withRemote: true });
    const info = await inspectRepo(r.root);
    expect(info).toMatchObject({ ok: true, defaultBranch: 'main', currentBranch: 'main' });
    if (!info.ok) throw new Error('expected ok');
    expect(same(info.root, r.root)).toBe(true);
  });
});

describe('samePath', () => {
  it('compares resolved paths case-insensitively on Windows', () => {
    if (process.platform !== 'win32') return;
    expect(samePath('C:/work/acme-app', 'c:/WORK/acme-app/')).toBe(true);
    expect(samePath('C:/work/acme-app', 'C:/work/acme-web')).toBe(false);
  });

  it('samePath keeps the resolved path and calls no realpath for a network link', () => {
    const native = vi.spyOn(realpathSync, 'native');
    const walk = vi.mocked(links.realpathLocal);
    walk.mockImplementation((path) => {
      throw new links.NetworkLinkError(path);
    });
    try {
      expect(samePath('C:/work/acme-app/link', 'C:/work/acme-app/link')).toBe(true);
      expect(samePath('C:/work/acme-app/link', 'C:/work/acme-app/other')).toBe(false);
      expect(walk).toHaveBeenCalled();
      // The fallback is the resolved path; samePath never reaches for the native realpath.
      expect(native).not.toHaveBeenCalled();
    } finally {
      native.mockRestore();
      walk.mockReset();
    }
  });
});

describe('inspectRepo and network links', () => {
  it('refuses a project path that leads over a link to a network location', async () => {
    const r = await repo();
    vi.mocked(links.findLinkProblem).mockReturnValueOnce({ path: 'C:/work/link', kind: 'network' });
    // The folder is a fine repository: only the link walk can make this a refusal.
    expect(await inspectRepo(r.root)).toEqual({
      ok: false,
      reason: 'not-a-repo',
      message:
        'This folder is, or lies behind, a link to a network location. Pick a folder on a local drive.',
    });
    expect(await inspectRepo(r.root)).toMatchObject({ ok: true });
  });

  it('names a folder on the way that cannot be read as unreadable, not as a network link', async () => {
    const r = await repo();
    vi.mocked(links.findLinkProblem).mockReturnValueOnce({
      path: 'C:/work/locked',
      kind: 'unreadable',
    });
    expect(await inspectRepo(r.root)).toEqual({
      ok: false,
      reason: 'not-a-repo',
      message:
        'A folder on the way to this folder could not be read. Pick a folder Orchtopus can read.',
    });
  });
});
