import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTempRepo, git, type TempRepo } from '../test-helpers/temp-repo';
import { runGit } from './git';
import {
  checkNewWorktree,
  checkRemovable,
  copyIntoWorktree,
  createWorktree,
  deleteUnusedBranch,
  ensureWorktreesExcluded,
  ignoredDigest,
  isSafeCopyEntry,
  listIgnoredForRemove,
  listWorktrees,
  removalMarker,
  removeWorktree,
  resolveBase,
  worktreeIsClean,
  writeRemovalMarker,
} from './worktrees';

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

function excludeFile(root: string): string {
  return join(root, '.git', 'info', 'exclude');
}

/** Files outside `.git` and `.claude/worktrees`, as sorted relative paths. */
function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).replaceAll('\\', '/');
      if (rel === '.git' || rel === '.claude/worktrees') continue;
      if (entry.isDirectory()) walk(full);
      else out.push(rel);
    }
  };
  walk(root);
  return out.sort();
}

function statusSnapshot(root: string): string[] {
  return git(root, ['status', '--porcelain', '--ignored=matching', '--untracked-files=all'])
    .split('\n')
    .filter((line) => line !== '' && !line.slice(3).startsWith('.claude/worktrees/'));
}

function gitExitCode(cwd: string, args: readonly string[]): number {
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
    return 0;
  } catch (err) {
    return (err as { status: number }).status;
  }
}

function expectRefused(result: unknown): void {
  const refused = (result as { refused?: unknown }).refused;
  expect(typeof refused).toBe('string');
}

const NO_COPY = { copyList: [], started: true } as const;
const UMLAUT = 'acme app Ä';
const WINDOWS_BUSY_TEXT =
  'Windows could not delete the worktree folder. Close programs that have it open (an editor, a terminal or Explorer) and try again.';
const DIRTY_TEXT =
  'The worktree has uncommitted changes or untracked files. Commit or remove them first.';
const OUTSIDE_TEXT = 'Orchtopus only removes worktrees under .claude/worktrees.';

function notAWorktreeText(path: string): string {
  return `The folder ${path} is not a worktree of the repository. Delete it by hand if you no longer need it.`;
}

function fixedStat(ino: bigint, birthtimeMs: bigint) {
  return () => Promise.resolve({ ino, birthtimeMs });
}

/**
 * The state a remove leaves when git unregistered the worktree but Windows kept files busy:
 * the admin dir under .git/worktrees is gone, the folder and its files are left.
 */
async function stuckWorktree(
  root: string,
  task: string,
  opts: {
    marker: boolean;
    stat?: (path: string) => Promise<{ ino: bigint; birthtimeMs: bigint }>;
  },
): Promise<string> {
  await ensureWorktreesExcluded(root);
  const { path } = await createWorktree({ root, task, branch: `orch/${task}`, base: 'main' });
  if (opts.marker) await writeRemovalMarker(root, path, { stat: opts.stat });
  rmSync(join(root, '.git', 'worktrees', task), { recursive: true, force: true });
  return path;
}

describe('ensureWorktreesExcluded', () => {
  it('adds the exclude line once and reports already-ignored next time', async () => {
    const r = await repo();
    expect(await ensureWorktreesExcluded(r.root)).toBe('added');
    expect(await ensureWorktreesExcluded(r.root)).toBe('already-ignored');
    const lines = readFileSync(excludeFile(r.root), 'utf8').split(/\r?\n/);
    expect(lines.filter((l) => l === '/.claude/worktrees/')).toHaveLength(1);
  });

  it('creates info/ when it is missing', async () => {
    const r = await repo();
    rmSync(join(r.root, '.git', 'info'), { recursive: true, force: true });
    expect(await ensureWorktreesExcluded(r.root)).toBe('added');
    expect(readFileSync(excludeFile(r.root), 'utf8')).toBe('/.claude/worktrees/\n');
  });

  it('refuses when a file under .claude/worktrees is tracked', async () => {
    const r = await repo();
    mkdirSync(join(r.root, '.claude', 'worktrees'), { recursive: true });
    writeFileSync(join(r.root, '.claude', 'worktrees', 'keep.txt'), 'x');
    git(r.root, ['add', '.claude/worktrees/keep.txt']);
    git(r.root, ['commit', '--quiet', '-m', 'track a file']);
    const result = await ensureWorktreesExcluded(r.root);
    expectRefused(result);
  });

  it('refuses when a later ! rule un-ignores .claude/worktrees', async () => {
    const r = await repo();
    mkdirSync(join(r.root, '.git', 'info'), { recursive: true });
    writeFileSync(excludeFile(r.root), '/.claude/worktrees/\n!/.claude/worktrees/\n');
    const result = await ensureWorktreesExcluded(r.root);
    expectRefused(result);
    expect((result as { refused: string }).refused).toContain('!');
  });
});

describe('createWorktree', () => {
  it('leaves the repository unchanged apart from info/exclude and worktree metadata', async () => {
    const r = await repo({ withRemote: true });
    const filesBefore = listFiles(r.root);
    const statusBefore = statusSnapshot(r.root);

    await ensureWorktreesExcluded(r.root);
    const { base } = await resolveBase(r.root, 'origin', 'main', false);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base,
    });
    await copyIntoWorktree(r.root, path, ['.env']);

    expect(listFiles(r.root)).toEqual(filesBefore);
    expect(statusSnapshot(r.root)).toEqual(statusBefore);
    expect(git(r.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
  });

  it('says whether it made the branch', async () => {
    const { root } = await repo();
    await ensureWorktreesExcluded(root);
    const made = await createWorktree({
      root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    expect(made.createdBranch).toBe(true);
    // Registered and present: nothing is added.
    const again = await createWorktree({
      root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    expect(again.createdBranch).toBe(false);
    // A branch that already exists is adopted, not made.
    git(root, ['branch', 'orch/report-export', 'main']);
    const adopted = await createWorktree({
      root,
      task: 'report-export',
      branch: 'orch/report-export',
      base: 'main',
    });
    expect(adopted.createdBranch).toBe(false);
  });

  it('creates the branch without upstream', async () => {
    const r = await repo({ withRemote: true });
    await ensureWorktreesExcluded(r.root);
    const { base } = await resolveBase(r.root, 'origin', 'main', false);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base,
    });
    expect(resolve(path)).toBe(resolve(r.root, '.claude', 'worktrees', 'upload-fix'));
    expect(git(path, ['symbolic-ref', '--short', 'HEAD'])).toBe('orch/upload-fix');
    expect(gitExitCode(r.root, ['config', 'branch.orch/upload-fix.merge'])).toBe(1);
  });

  it('create is idempotent', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const input = { root: r.root, task: 'upload-fix', branch: 'orch/upload-fix', base: 'main' };
    const first = await createWorktree(input);
    const second = await createWorktree(input);
    expect(second.path).toBe(first.path);
  });

  it('recreates the folder of a registered worktree whose folder is gone, keeping the branch', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const input = { root: r.root, task: 'upload-fix', branch: 'orch/upload-fix', base: 'main' };
    const { path } = await createWorktree(input);
    writeFileSync(join(path, 'note.txt'), 'work\n');
    git(path, ['add', 'note.txt']);
    git(path, ['commit', '--quiet', '-m', 'work on the task']);
    rmSync(path, { recursive: true, force: true });

    const again = await createWorktree(input);
    expect(again.path).toBe(path);
    expect(existsSync(join(path, 'note.txt'))).toBe(true);
    expect(git(path, ['symbolic-ref', '--short', 'HEAD'])).toBe('orch/upload-fix');
  });

  it('finishes a create that stopped after git made the branch', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    // `worktree add -b` writes the branch before the checkout; a crash leaves only the branch.
    git(r.root, ['branch', '--no-track', 'orch/upload-fix', 'main']);
    const input = { root: r.root, task: 'upload-fix', branch: 'orch/upload-fix', base: 'main' };
    const { path } = await createWorktree(input);
    expect(git(path, ['symbolic-ref', '--short', 'HEAD'])).toBe('orch/upload-fix');
    expect(gitExitCode(r.root, ['config', 'branch.orch/upload-fix.merge'])).toBe(1);
  });

  it('finishes a re-create that stopped after the worktree entry was removed', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const input = { root: r.root, task: 'upload-fix', branch: 'orch/upload-fix', base: 'main' };
    const { path } = await createWorktree(input);
    writeFileSync(join(path, 'note.txt'), 'work\n');
    git(path, ['add', 'note.txt']);
    git(path, ['commit', '--quiet', '-m', 'work on the task']);
    git(r.root, ['worktree', 'remove', path]);

    const again = await createWorktree(input);
    expect(again.path).toBe(path);
    expect(existsSync(join(path, 'note.txt'))).toBe(true);
    expect(git(path, ['symbolic-ref', '--short', 'HEAD'])).toBe('orch/upload-fix');
  });

  it('refuses an invalid task name', async () => {
    const r = await repo();
    await expect(
      createWorktree({ root: r.root, task: '../x', branch: 'orch/x', base: 'main' }),
    ).rejects.toThrow();
  });

  it('createWorktree deletes a stale marker', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const marker = await removalMarker(r.root, 'upload-fix');
    mkdirSync(join(marker, '..'), { recursive: true });
    writeFileSync(marker, JSON.stringify({ adminId: 'upload-fix', head: '' }));
    await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('works on a repository path with a space', async () => {
    const r = await repo({ dirName: 'acme app é' });
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });
});

describe('deleteUnusedBranch', () => {
  async function madeBranch(task: string): Promise<{ root: string; path: string }> {
    const { root } = await repo();
    await ensureWorktreesExcluded(root);
    const { path } = await createWorktree({ root, task, branch: `orch/${task}`, base: 'main' });
    return { root, path };
  }

  it('deletes a branch that never moved since it was created, once no worktree has it', async () => {
    const { root, path } = await madeBranch('upload-fix');
    expect(await deleteUnusedBranch(root, 'orch/upload-fix')).toBe('kept');
    expect(await removeWorktree(root, path, NO_COPY)).toBe('removed');
    expect(await deleteUnusedBranch(root, 'orch/upload-fix')).toBe('deleted');
    expect(git(root, ['branch', '--list', 'orch/upload-fix'])).toBe('');
  });

  it('keeps a branch with a commit, and a branch that does not exist', async () => {
    const { root, path } = await madeBranch('report-export');
    writeFileSync(join(path, 'notes.txt'), 'work\n');
    git(path, ['add', 'notes.txt']);
    git(path, ['commit', '-m', 'work']);
    expect(await removeWorktree(root, path, NO_COPY)).toBe('removed');
    expect(await deleteUnusedBranch(root, 'orch/report-export')).toBe('kept');
    expect(git(root, ['branch', '--list', 'orch/report-export'])).toContain('orch/report-export');
    expect(await deleteUnusedBranch(root, 'orch/no-such-branch')).toBe('kept');
  });
});

describe('checkNewWorktree', () => {
  it('accepts a new task and branch', async () => {
    const r = await repo();
    expect(await checkNewWorktree(r.root, 'upload-fix', 'orch/upload-fix')).toBeNull();
  });

  it('rejects a duplicate task and an existing branch', async () => {
    const r = await repo({ withRemote: true });
    await ensureWorktreesExcluded(r.root);
    await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    expect(await checkNewWorktree(r.root, 'upload-fix', 'orch/other')).toContain(
      'A worktree named upload-fix already exists',
    );
    expect(await checkNewWorktree(r.root, 'report-export', 'orch/upload-fix')).toContain(
      'The branch orch/upload-fix already exists',
    );

    git(r.root, ['branch', 'orch/i18n-de', 'main']);
    git(r.root, ['push', '--quiet', 'origin', 'orch/i18n-de']);
    git(r.root, ['branch', '-D', 'orch/i18n-de']);
    expect(await checkNewWorktree(r.root, 'i18n-de', 'orch/i18n-de')).toContain(
      'A remote already has a branch orch/i18n-de',
    );
  });

  it('rejects an invalid task name and branch', async () => {
    const r = await repo();
    expect(await checkNewWorktree(r.root, 'Upload_Fix', 'orch/x')).toContain(
      'Use lower-case letters',
    );
    expect(await checkNewWorktree(r.root, 'upload-fix', 'orch/upload..fix')).toContain(
      'is not a valid branch name',
    );
  });
});

describe('copyIntoWorktree', () => {
  it('copies .env, reports a missing file, refuses ../outside and C:\\x', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    const result = await copyIntoWorktree(r.root, path, [
      '.env',
      '.env.local',
      '../outside',
      'C:\\x',
      '/etc/passwd',
      '.git',
      '.claude/worktrees/upload-fix',
    ]);
    expect(result).toEqual({
      copied: ['.env'],
      missing: ['.env.local'],
      refused: ['../outside', 'C:\\x', '/etc/passwd', '.git', '.claude/worktrees/upload-fix'],
    });
    expect(readFileSync(join(path, '.env'), 'utf8')).toBe('API_URL=http://localhost\n');
    expect(await worktreeIsClean(path)).toBe(true);
  });
});

describe('isSafeCopyEntry', () => {
  it.each(['.env', '.env.local', 'config/local.json', './.env', '.claude/settings.local.json'])(
    'accepts %s',
    (entry) => {
      expect(isSafeCopyEntry(entry)).toBe(true);
    },
  );

  it.each([
    '',
    '.',
    '../outside',
    'a/../../b',
    'C:\\x',
    '/etc/passwd',
    '\\\\host\\share',
    '.git',
    '.GIT/config',
    './.git/hooks',
    '.git.',
    '.claude',
    '.claude/worktrees',
    '.claude\\worktrees\\upload-fix',
    '.Claude/Worktrees/x',
    '.env:stream',
  ])('refuses %s', (entry) => {
    expect(isSafeCopyEntry(entry)).toBe(false);
  });
});

describe('resolveBase', () => {
  it('uses the fetched remote branch', async () => {
    const r = await repo({ withRemote: true });
    expect(await resolveBase(r.root, 'origin', 'main', false)).toEqual({
      base: 'origin/main',
      fetchFailed: false,
    });
  });

  it('reports fetchFailed when the remote is gone', async () => {
    const r = await repo({ withRemote: true });
    if (r.remote === null) throw new Error('expected remote');
    rmSync(r.remote, { recursive: true, force: true });
    const failed = await resolveBase(r.root, 'origin', 'main', false);
    expect(failed.fetchFailed).toBe(true);
    expect(failed.base).toBe('');
    expect(failed.message).toContain('Fetching main from origin failed');
    expect(failed.message).not.toContain('Sign in with git');
    expect(await resolveBase(r.root, 'origin', 'main', true)).toEqual({
      base: 'main',
      fetchFailed: false,
    });
  });

  it('asks the user to sign in when the remote refuses the login', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="demo"' });
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const { port } = server.address() as AddressInfo;
      const r = await repo();
      git(r.root, ['remote', 'add', 'origin', `http://127.0.0.1:${String(port)}/acme-app.git`]);
      // Plain http needs the user's own global allowance; the app's fetch allows https, ssh and file.
      const refused = await resolveBase(r.root, 'origin', 'main', false);
      expect(refused).toEqual({
        base: '',
        fetchFailed: true,
        message: "Fetching main from origin failed: fatal: transport 'http' not allowed",
      });
      const globalFile = join(r.root, '..', `${r.root.split(/[\\/]/).pop() ?? 'repo'}-gitconfig`);
      writeFileSync(
        globalFile,
        '[user]\n\tname = Demo\n\temail = demo@example.test\n[protocol "http"]\n\tallow = always\n',
      );
      vi.stubEnv('GIT_CONFIG_GLOBAL', globalFile);
      try {
        const failed = await resolveBase(r.root, 'origin', 'main', false);
        expect(failed.fetchFailed).toBe(true);
        expect(failed.message).toContain('Fetching main from origin failed');
        expect(failed.message).toMatch(/[^\s] Sign in with git in a terminal, then try again\.$/);
      } finally {
        vi.unstubAllEnvs();
        rmSync(globalFile, { force: true });
      }
    } finally {
      await new Promise<void>((done) => {
        server.close(() => {
          done();
        });
      });
    }
  });

  it('uses the local branch without a remote', async () => {
    const r = await repo();
    expect(await resolveBase(r.root, null, 'main', false)).toEqual({
      base: 'main',
      fetchFailed: false,
    });
  });
});

describe('removeWorktree', () => {
  it('refuses removal with an untracked file and removes a clean worktree keeping the branch', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    writeFileSync(join(path, 'notes.txt'), 'draft');
    expect(await worktreeIsClean(path)).toBe(false);
    expectRefused(await removeWorktree(r.root, path));
    expect(existsSync(path)).toBe(true);

    rmSync(join(path, 'notes.txt'));
    expect(await worktreeIsClean(path)).toBe(true);
    expect(await removeWorktree(r.root, path)).toBe('removed');
    expect(existsSync(path)).toBe(false);
    expect(git(r.root, ['branch', '--list', 'orch/upload-fix'])).toContain('orch/upload-fix');
    expect(await removeWorktree(r.root, path)).toBe('removed');
  });

  it('finishes a partial remove when the folder is gone but the worktree is still registered', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'report-export',
      branch: 'orch/report-export',
      base: 'main',
    });
    // An unrelated stale worktree of the user (e.g. on an unmounted drive) must survive.
    const other = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    rmSync(other.path, { recursive: true, force: true });
    rmSync(path, { recursive: true, force: true });
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).toContain('report-export');

    expect(await removeWorktree(r.root, path)).toBe('removed');
    const listed = git(r.root, ['worktree', 'list', '--porcelain']);
    expect(listed).not.toContain('report-export');
    expect(listed).toContain('upload-fix');
    expect(git(r.root, ['branch', '--list', 'orch/report-export'])).toContain('orch/report-export');
    expect(await removeWorktree(r.root, path)).toBe('removed');
  });

  it('removes the empty folder Windows left behind after the worktree was removed', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    git(r.root, ['worktree', 'remove', path]);
    mkdirSync(path);
    expect(await removeWorktree(r.root, path)).toBe('removed');
    expect(existsSync(path)).toBe(false);
  });

  it('says Windows holds the folder when the empty leftover folder stays busy', async () => {
    const r = await repo();
    const path = join(r.root, '.claude', 'worktrees', 'upload-fix');
    mkdirSync(path, { recursive: true });
    const busy = () => Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    const result = await removeWorktree(r.root, path, { removeDir: busy, retryMs: 0 });
    expectRefused(result);
    expect(result).toEqual({ refused: WINDOWS_BUSY_TEXT });
    expect(existsSync(path)).toBe(true);
  });

  it('refuses an unregistered folder that is not empty', async () => {
    const r = await repo();
    const path = join(r.root, '.claude', 'worktrees', 'report-export');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'notes.txt'), 'draft');
    const result = await removeWorktree(r.root, path);
    expectRefused(result);
    expect(result).toEqual({ refused: notAWorktreeText(path) });
    expect(existsSync(join(path, 'notes.txt'))).toBe(true);
  });

  it('finishes a remove whose folder git already unregistered', async () => {
    const r = await repo({ dirName: 'acme app Ä' });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: true });
    expect(existsSync(join(path, '.git'))).toBe(true);
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).not.toContain('upload-fix');
    const marker = await removalMarker(r.root, 'upload-fix');
    expect(existsSync(marker)).toBe(true);
    expect(await checkRemovable(r.root, path, NO_COPY)).toEqual({ kind: 'resume-marked' });

    expect(await removeWorktree(r.root, path)).toBe('removed');
    expect(existsSync(path)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(git(r.root, ['branch', '--list', 'orch/upload-fix'])).toContain('orch/upload-fix');
  });

  it('finishes a stuck remove when git already deleted the .git file', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: true });
    rmSync(join(path, '.git'));
    expect(await removeWorktree(r.root, path)).toBe('removed');
    expect(existsSync(path)).toBe(false);
  });

  it('refuses an unregistered folder without a marker', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: false });
    const check = await checkRemovable(r.root, path, NO_COPY);
    expect(check).toEqual({ kind: 'refused', message: notAWorktreeText(path) });
    const result = await removeWorktree(r.root, path);
    expect(result).toEqual({ refused: notAWorktreeText(path) });
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('refuses when the marker does not match', async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const first = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    // A crash after git removed the worktree, before the marker was deleted.
    await writeRemovalMarker(r.root, first.path);
    git(r.root, ['worktree', 'remove', first.path]);
    // A fresh worktree of the same task (same admin id), made by hand, then unregistered.
    git(r.root, ['worktree', 'add', '--quiet', '-b', 'side', first.path, 'main']);
    rmSync(join(r.root, '.git', 'worktrees', 'upload-fix'), { recursive: true, force: true });
    const marker = await removalMarker(r.root, 'upload-fix');
    expect(existsSync(marker)).toBe(true);

    expect((await checkRemovable(r.root, first.path, NO_COPY)).kind).toBe('refused');
    expectRefused(await removeWorktree(r.root, first.path));
    expect(existsSync(join(first.path, 'README.md'))).toBe(true);
  });

  it('never resumes on a drive without folder identity (ino 0)', async () => {
    const r = await repo({ dirName: UMLAUT });
    const zero = () => Promise.resolve({ ino: 0n, birthtimeMs: 0n });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: true, stat: zero });
    expect((await checkRemovable(r.root, path, NO_COPY, { stat: zero })).kind).toBe('refused');
    expectRefused(await removeWorktree(r.root, path, { stat: zero }));
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('resumes when the marker exists and the entry is still registered', async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    // A crash after the marker was written, before git ran.
    await writeRemovalMarker(r.root, path);
    expect(await checkRemovable(r.root, path, NO_COPY)).toEqual({ kind: 'ok' });
    expect(await removeWorktree(r.root, path)).toBe('removed');
    expect(existsSync(path)).toBe(false);
    expect(existsSync(await removalMarker(r.root, 'upload-fix'))).toBe(false);
  });

  it('a busy folder keeps the marker', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: true });
    let calls = 0;
    const busy = () => {
      calls += 1;
      return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    };
    const result = await removeWorktree(r.root, path, { removeDir: busy, retryMs: 0 });
    expectRefused(result);
    expect(result).toEqual({ refused: WINDOWS_BUSY_TEXT });
    expect(calls).toBe(5);
    expect(existsSync(await removalMarker(r.root, 'upload-fix'))).toBe(true);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('refuses a non-busy delete error at once and names it', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: true });
    let calls = 0;
    const broken = () => {
      calls += 1;
      return Promise.reject(Object.assign(new Error('bad'), { code: 'EINVAL' }));
    };
    const result = await removeWorktree(r.root, path, { removeDir: broken, retryMs: 0 });
    expect(result).toEqual({ refused: `Could not delete ${path} (EINVAL). Delete it by hand.` });
    expect(calls).toBe(1);
    expect(existsSync(await removalMarker(r.root, 'upload-fix'))).toBe(true);
  });

  it('finishes a remove whose folder and entry are gone but whose marker is left', async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    // A crash after git removed the worktree, before the marker was deleted.
    await writeRemovalMarker(r.root, path);
    git(r.root, ['worktree', 'remove', path]);
    const marker = await removalMarker(r.root, 'upload-fix');
    expect(existsSync(marker)).toBe(true);
    expect(await removeWorktree(r.root, path)).toBe('removed');
    expect(existsSync(marker)).toBe(false);
  });

  it('deletes the marker when git refuses the remove and the entry stays registered', async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    // Git refuses to remove a worktree with a submodule: not a lock, not a busy folder.
    const sub = await repo({ dirName: 'docs-site' });
    git(path, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      sub.root,
      'docs',
    ]);
    git(path, ['commit', '--quiet', '-m', 'add docs submodule']);
    expect(await worktreeIsClean(path)).toBe(true);
    const marker = await removalMarker(r.root, 'upload-fix');
    let markerBeforeGit: boolean | null = null;
    let stderr = '';
    const result = await removeWorktree(r.root, path, {
      runGit: async (args, opts) => {
        if (args[0] === 'worktree' && args[1] === 'remove') markerBeforeGit = existsSync(marker);
        const res = await runGit(args, opts);
        if (args[1] === 'remove') stderr = res.stderr;
        return res;
      },
    });
    expect(markerBeforeGit).toBe(true);
    expect(stderr).toMatch(/submodules/);
    expectRefused(result);
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).toContain('upload-fix');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('refuses while the admin dir is still there, even when git does not list the folder', async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    await writeRemovalMarker(r.root, path);
    // The entry records another path, so `git worktree list` misses this folder (as it
    // would when the list fails), while its admin dir is still there.
    writeFileSync(
      join(r.root, '.git', 'worktrees', 'upload-fix', 'gitdir'),
      `${join(r.root, '..', 'elsewhere', '.git')}\n`,
    );
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).not.toContain(
      '.claude/worktrees/upload-fix',
    );
    expect((await checkRemovable(r.root, path, NO_COPY)).kind).toBe('refused');
    expect(await removeWorktree(r.root, path)).toEqual({ refused: notAWorktreeText(path) });
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('refuses a junction that points outside .claude/worktrees', async () => {
    const r = await repo({ dirName: UMLAUT });
    const target = join(r.root, '..', 'outside-target');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    const path = join(r.root, '.claude', 'worktrees', 'upload-fix');
    mkdirSync(join(path, '..'), { recursive: true });
    symlinkSync(target, path, 'junction');
    const id = statSync(path, { bigint: true });
    const marker = await removalMarker(r.root, 'upload-fix');
    mkdirSync(join(marker, '..'), { recursive: true });
    writeFileSync(
      marker,
      JSON.stringify({
        adminId: 'upload-fix',
        head: '',
        folder: { ino: id.ino.toString(), birthtimeMs: id.birthtimeMs.toString() },
      }),
    );
    expect((await checkRemovable(r.root, path, NO_COPY)).kind).toBe('refused');
    expect(await removeWorktree(r.root, path)).toEqual({ refused: notAWorktreeText(path) });
    expect(existsSync(join(target, 'keep.txt'))).toBe(true);
  });

  it('refuses when the .git file names another admin dir', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: true });
    // Git marks the .git file hidden, which Windows will not overwrite in place.
    rmSync(join(path, '.git'));
    writeFileSync(
      join(path, '.git'),
      `gitdir: ${join(r.root, '.git', 'worktrees', 'other').replaceAll('\\', '/')}\n`,
    );
    expect((await checkRemovable(r.root, path, NO_COPY)).kind).toBe('refused');
    expect(await removeWorktree(r.root, path)).toEqual({ refused: notAWorktreeText(path) });
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('matches only when ino and birthtime both equal the marker', async () => {
    const r = await repo({ dirName: UMLAUT });
    const marked = fixedStat(5n, 7n);
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: true, stat: marked });
    expect(await checkRemovable(r.root, path, NO_COPY, { stat: marked })).toEqual({
      kind: 'resume-marked',
    });
    const otherIno = fixedStat(6n, 7n);
    expect((await checkRemovable(r.root, path, NO_COPY, { stat: otherIno })).kind).toBe('refused');
    expectRefused(await removeWorktree(r.root, path, { stat: otherIno }));
    const otherBirth = fixedStat(5n, 8n);
    expect((await checkRemovable(r.root, path, NO_COPY, { stat: otherBirth })).kind).toBe(
      'refused',
    );
    expectRefused(await removeWorktree(r.root, path, { stat: otherBirth }));
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('never matches when only the ino or only the birthtime is 0', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await stuckWorktree(r.root, 'upload-fix', { marker: false });
    for (const zero of [fixedStat(0n, 7n), fixedStat(5n, 0n)]) {
      await writeRemovalMarker(r.root, path, { stat: zero });
      expect((await checkRemovable(r.root, path, NO_COPY, { stat: zero })).kind).toBe('refused');
      expectRefused(await removeWorktree(r.root, path, { stat: zero }));
    }
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('checkRemovable is ok for a clean worktree and refuses a dirty one', async () => {
    const r = await repo();
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    expect(await checkRemovable(r.root, path, NO_COPY)).toEqual({ kind: 'ok' });
    writeFileSync(join(path, 'notes.txt'), 'draft');
    expect(await checkRemovable(r.root, path, NO_COPY)).toEqual({
      kind: 'refused',
      message: DIRTY_TEXT,
    });
    expect(await removeWorktree(r.root, path)).toEqual({ refused: DIRTY_TEXT });
    expect(await checkRemovable(r.root, r.root, NO_COPY)).toEqual({
      kind: 'refused',
      message: OUTSIDE_TEXT,
    });
    expect(existsSync(join(path, 'notes.txt'))).toBe(true);
  });

  it('refuses a path outside .claude/worktrees, even a registered worktree', async () => {
    const r = await repo();
    const outside = join(r.root, '..', 'acme-app-side');
    git(r.root, ['worktree', 'add', '--quiet', '-b', 'side', outside, 'main']);
    const result = await removeWorktree(r.root, outside);
    expect(result).toEqual({ refused: OUTSIDE_TEXT });
    expect(existsSync(outside)).toBe(true);
    expectRefused(await removeWorktree(r.root, r.root));
  });
});

/** The state a `git worktree add` killed while initializing leaves: locked, detached, half there. */
async function killedAdd(root: string, task: string, reason = 'initializing'): Promise<string> {
  await ensureWorktreesExcluded(root);
  const { path } = await createWorktree({ root, task, branch: `orch/${task}`, base: 'main' });
  writeFileSync(join(adminDir(root, task), 'locked'), reason);
  writeFileSync(join(adminDir(root, task), 'HEAD'), `${git(root, ['rev-parse', 'main'])}\n`);
  rmSync(join(path, 'README.md'));
  rmSync(join(path, '.gitignore'));
  return path;
}

function adminDir(root: string, task: string): string {
  return join(root, '.git', 'worktrees', task);
}

function lockedSentence(reason: string, path: string): string {
  return `The worktree is locked (${reason}). Unlock it with git worktree unlock "${path}", then try again.`;
}

function leadsOutsideText(path: string): string {
  return `The folder ${path} leads outside .claude/worktrees. Delete it by hand if you no longer need it.`;
}

const NEVER = { copyList: [], started: false } as const;
const REPORT = { task: 'report-export', branch: 'orch/report-export', base: 'main' } as const;

/**
 * A resumed start on `root` must end with the branch checked out and nothing locked.
 * `createdBranch`: true only when the repair itself had to make the branch again; a branch the
 * killed add left is adopted (false), so a cancel never deletes it (fail-safe).
 */
async function expectRepairedByCreate(
  root: string,
  path: string,
  createdBranch: boolean,
): Promise<void> {
  expect(await createWorktree({ root, ...REPORT })).toEqual({ path, createdBranch });
  expect(git(root, ['worktree', 'list', '--porcelain'])).not.toMatch(/^locked/m);
  expect(existsSync(join(path, 'README.md'))).toBe(true);
  expect(git(path, ['symbolic-ref', '--short', 'HEAD'])).toBe('orch/report-export');
}

/** A remove of a never-started session must drop the entry and keep the branch. */
async function expectRepairedByRemove(root: string, path: string): Promise<void> {
  expect(await removeWorktree(root, path, { started: false })).toBe('removed');
  expect(existsSync(path)).toBe(false);
  expect(git(root, ['worktree', 'list', '--porcelain'])).not.toContain('report-export');
  expect(git(root, ['branch', '--list', 'orch/report-export'])).toContain('orch/report-export');
}

describe('locked initializing', () => {
  it('parses locked with and without a reason', async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const a = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    const b = await createWorktree({ root: r.root, ...REPORT });
    git(r.root, ['worktree', 'lock', a.path]);
    git(r.root, ['worktree', 'lock', '--reason', 'on a USB drive', b.path]);
    const list = await listWorktrees(r.root);
    expect(list.find((w) => resolve(w.path) === resolve(a.path))).toEqual({
      path: expect.any(String) as unknown,
      branch: 'refs/heads/orch/upload-fix',
      locked: '',
      prunable: false,
    });
    expect(list.find((w) => resolve(w.path) === resolve(b.path))?.locked).toBe('on a USB drive');
    expect(list.find((w) => resolve(w.path) === resolve(r.root))?.locked).toBeNull();
    git(r.root, ['worktree', 'unlock', a.path]);
    rmSync(a.path, { recursive: true, force: true });
    const pruned = (await listWorktrees(r.root)).find((w) => w.branch?.endsWith('upload-fix'));
    expect(pruned?.prunable).toBe(true);
  });

  it('a resumed start repairs a killed add', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    await expectRepairedByCreate(r.root, path, false);
  });

  it('repairs a locked entry whose folder is already gone (crash between delete and unlock)', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    rmSync(path, { recursive: true, force: true });
    await expectRepairedByCreate(r.root, path, false);
    const again = await killedAdd(r.root, 'report-export');
    rmSync(again, { recursive: true, force: true });
    expect(await checkRemovable(r.root, again, NEVER)).toEqual({ kind: 'never-started' });
    await expectRepairedByRemove(r.root, again);
  });

  it('repairs an unlocked, detached entry whose folder is gone (crash between unlock and add)', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    rmSync(path, { recursive: true, force: true });
    git(r.root, ['worktree', 'unlock', path]);
    await expectRepairedByCreate(r.root, path, false);
  });

  it('repairs a locked entry without HEAD', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    rmSync(join(adminDir(r.root, 'report-export'), 'HEAD'));
    await expectRepairedByCreate(r.root, path, false);
    const again = await killedAdd(r.root, 'report-export');
    rmSync(join(adminDir(r.root, 'report-export'), 'HEAD'));
    await expectRepairedByRemove(r.root, again);
  });

  it('recreates the branch when the killed add never wrote it', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    git(r.root, ['branch', '-D', 'orch/report-export']);
    await expectRepairedByCreate(r.root, path, true);
    expect(gitExitCode(r.root, ['config', 'branch.orch/report-export.merge'])).toBe(1);
  });

  it('a busy folder keeps the entry locked, so the next attempt resumes', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    expect(
      await removeWorktree(r.root, path, {
        started: false,
        removeDir: () => Promise.reject(busy),
        retryMs: 0,
      }),
    ).toEqual({ refused: WINDOWS_BUSY_TEXT });
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).toContain('locked initializing');
    await expectRepairedByRemove(r.root, path);
  });

  it('a localized lock reason counts for a never-started session', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export', 'wird initialisiert');
    expect(await checkRemovable(r.root, path, NEVER)).toEqual({ kind: 'never-started' });
    await expectRepairedByRemove(r.root, path);
  });

  it("refuses a lock on a started session's worktree", async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const { path } = await createWorktree({ root: r.root, ...REPORT });
    git(r.root, ['worktree', 'lock', '--reason', 'on a USB drive', path]);
    const text = lockedSentence('on a USB drive', path);
    expect(await checkRemovable(r.root, path, NO_COPY)).toEqual({ kind: 'refused', message: text });
    expect(await removeWorktree(r.root, path, { started: true })).toEqual({ refused: text });
    expect(existsSync(join(path, 'README.md'))).toBe(true);
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).toContain('locked on a USB drive');
  });

  it('refuses any lock when started is not given', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    expect(await removeWorktree(r.root, path)).toEqual({
      refused: lockedSentence('initializing', path),
    });
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).toContain('locked initializing');
    expect(existsSync(join(path, '.env.example'))).toBe(true);
  });

  it('an unrelated locked worktree survives', async () => {
    const r = await repo({ dirName: UMLAUT });
    await ensureWorktreesExcluded(r.root);
    const other = await createWorktree({
      root: r.root,
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'main',
    });
    git(r.root, ['worktree', 'lock', '--reason', 'initializing', other.path]);
    const path = await killedAdd(r.root, 'report-export');
    await expectRepairedByRemove(r.root, path);
    expect(existsSync(join(other.path, 'README.md'))).toBe(true);
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).toContain('locked initializing');
  });

  it('a junction in place of the folder is refused', async () => {
    const r = await repo({ dirName: UMLAUT });
    const path = await killedAdd(r.root, 'report-export');
    const target = join(r.root, '..', 'outside-target');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    rmSync(path, { recursive: true, force: true });
    symlinkSync(target, path, 'junction');
    const text = leadsOutsideText(path);
    await expect(createWorktree({ root: r.root, ...REPORT })).rejects.toThrow(text);
    expect(await checkRemovable(r.root, path, NEVER)).toEqual({ kind: 'refused', message: text });
    expect(await removeWorktree(r.root, path, { started: false })).toEqual({ refused: text });
    expect(existsSync(join(target, 'keep.txt'))).toBe(true);
    expect(git(r.root, ['worktree', 'list', '--porcelain'])).toContain('locked initializing');
  });
});

/** A worktree of a fresh repo whose shared info/exclude also ignores `rules`. */
async function ignoredSetup(
  rules: readonly string[] = [],
): Promise<{ root: string; path: string }> {
  const r = await repo({ dirName: UMLAUT });
  await ensureWorktreesExcluded(r.root);
  if (rules.length > 0) {
    const current = readFileSync(excludeFile(r.root), 'utf8');
    writeFileSync(excludeFile(r.root), `${current}${rules.join('\n')}\n`);
  }
  const { path } = await createWorktree({
    root: r.root,
    task: 'upload-fix',
    branch: 'orch/upload-fix',
    base: 'main',
  });
  return { root: r.root, path };
}

describe('ignored files on remove', () => {
  it('unchanged copies are not listed', async () => {
    const { root, path } = await ignoredSetup();
    await copyIntoWorktree(root, path, ['.env']);
    expect(await listIgnoredForRemove(root, path, ['.env'])).toEqual([]);
    expect(await checkRemovable(root, path, { copyList: ['.env'], started: true })).toEqual({
      kind: 'ok',
    });
  });

  it('an edited copy is listed', async () => {
    const { root, path } = await ignoredSetup();
    await copyIntoWorktree(root, path, ['.env']);
    writeFileSync(join(path, '.env'), 'API_URL=http://localhost:8080\n');
    expect(await listIgnoredForRemove(root, path, ['.env'])).toEqual(['.env']);
    // Not on the copy list: listed even when unchanged.
    expect(await listIgnoredForRemove(root, path, [])).toEqual(['.env']);
  });

  it('a copy-list folder with one changed file is listed', async () => {
    const { root, path } = await ignoredSetup(['config/']);
    mkdirSync(join(root, 'config', 'nested'), { recursive: true });
    writeFileSync(join(root, 'config', 'a.json'), '{"a":1}\n');
    writeFileSync(join(root, 'config', 'nested', 'b.json'), '{"b":1}\n');
    await copyIntoWorktree(root, path, ['config']);
    expect(await listIgnoredForRemove(root, path, ['config'])).toEqual([]);
    writeFileSync(join(path, 'config', 'nested', 'b.json'), '{"b":2}\n');
    expect(await listIgnoredForRemove(root, path, ['config'])).toEqual(['config/']);
    writeFileSync(join(path, 'config', 'nested', 'b.json'), '{"b":1}\n');
    writeFileSync(join(path, 'config', 'extra.json'), '{}\n');
    expect(await listIgnoredForRemove(root, path, ['config'])).toEqual(['config/']);
  });

  it('an ignored folder holding a copy-list entry is listed as the folder', async () => {
    const { root, path } = await ignoredSetup(['config/']);
    mkdirSync(join(root, 'config'));
    writeFileSync(join(root, 'config', 'a.json'), '{"a":1}\n');
    await copyIntoWorktree(root, path, ['config/a.json']);
    expect(await listIgnoredForRemove(root, path, ['config/a.json'])).toEqual(['config/']);
  });

  it('a non-ASCII ignored file is listed unquoted', async () => {
    const { root, path } = await ignoredSetup(['*.log']);
    writeFileSync(join(path, 'Ä.log'), 'log\n');
    expect(await listIgnoredForRemove(root, path, [])).toEqual(['Ä.log']);
  });

  it('checkRemovable lists the first 20 entries, counts the rest and digests the full list', async () => {
    const { root, path } = await ignoredSetup(['*.log']);
    const names = Array.from({ length: 25 }, (_, i) => `run-${String(i).padStart(2, '0')}.log`);
    for (const name of names) writeFileSync(join(path, name), 'log\n');
    const check = await checkRemovable(root, path, { copyList: [], started: true });
    expect(check).toEqual({
      kind: 'ignored',
      entries: names.slice(0, 20),
      more: 5,
      digest: ignoredDigest(names),
    });
  });

  it('ignoredDigest is the sha256 of the sorted list joined by newlines', () => {
    const expected = createHash('sha256').update('.env\nÄ.log').digest('hex');
    expect(ignoredDigest(['Ä.log', '.env'])).toBe(expected);
  });

  it('removeWorktree keeps ignored files unless the digest of the list is confirmed', async () => {
    const { root, path } = await ignoredSetup(['*.log']);
    writeFileSync(join(path, 'Ä.log'), 'log\n');
    const digest = ignoredDigest(['Ä.log']);
    const refused = await removeWorktree(root, path, { copyList: [] });
    expect(refused).toMatchObject({ ignored: { entries: ['Ä.log'], more: 0, digest } });
    expect(existsSync(join(path, 'Ä.log'))).toBe(true);
    const other = await removeWorktree(root, path, {
      copyList: [],
      deleteIgnored: { digest: ignoredDigest(['other.log']) },
    });
    expect(other).toMatchObject({ ignored: { digest } });
    expect(existsSync(join(path, 'Ä.log'))).toBe(true);
    expect(await removeWorktree(root, path, { copyList: [], deleteIgnored: { digest } })).toBe(
      'removed',
    );
    expect(existsSync(path)).toBe(false);
  });

  it.runIf(process.platform === 'win32')(
    'a copy that cannot be read counts as changed and is listed',
    async () => {
      const { root, path } = await ignoredSetup(['config/']);
      mkdirSync(join(root, 'config'));
      writeFileSync(join(root, 'config', 'a.json'), '{"a":1}\n');
      await copyIntoWorktree(root, path, ['config']);
      const locked = join(path, 'config', 'a.json');
      const user = process.env['USERNAME'] ?? '';
      // Read denied: lstat works, open fails (EPERM), as for a file another process locks.
      execFileSync('icacls', [locked, '/deny', `${user}:(R)`], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        expect(await listIgnoredForRemove(root, path, ['config'])).toEqual(['config/']);
      } finally {
        execFileSync('icacls', [locked, '/remove:d', user], { stdio: 'ignore', windowsHide: true });
      }
    },
  );

  it('a git status failure is a refusal, not a throw', async () => {
    const { root, path } = await ignoredSetup();
    const failingStatus: typeof runGit = (args, opts) =>
      args.includes('--ignored=matching')
        ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: index file corrupt' })
        : runGit(args, opts);
    const message =
      'Git could not list the ignored files in the worktree, so nothing was removed. git status failed: fatal: index file corrupt';
    expect(
      await checkRemovable(root, path, { copyList: [], started: true }, { runGit: failingStatus }),
    ).toEqual({ kind: 'refused', message });
    expect(await removeWorktree(root, path, { runGit: failingStatus })).toEqual({
      refused: message,
    });
    expect(existsSync(path)).toBe(true);
  });

  it('a worktree rename whose source starts with R does not hide the next entry', async () => {
    const { root, path } = await ignoredSetup(['*.log']);
    writeFileSync(join(path, 'Ä.log'), 'log\n');
    // An intent-to-add file that matches a deleted one is a worktree rename: git prints
    // " R README-new.md\0README.md\0", so the source field starts with R.
    renameSync(join(path, 'README.md'), join(path, 'README-new.md'));
    git(path, ['add', '-N', 'README-new.md']);
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: path,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(status).toMatch(/^ R README\.md -> README-new\.md$/m);
    expect(await listIgnoredForRemove(root, path, [])).toEqual(['Ä.log']);
  });

  it('compares links by target', async () => {
    const { root, path } = await ignoredSetup(['config/']);
    const targetA = join(root, '..', 'target-a');
    const targetB = join(root, '..', 'target-b');
    mkdirSync(targetA);
    mkdirSync(targetB);
    mkdirSync(join(root, 'config'));
    mkdirSync(join(path, 'config'));
    symlinkSync(targetA, join(root, 'config', 'link'), 'junction');
    symlinkSync(targetA, join(path, 'config', 'link'), 'junction');
    expect(await listIgnoredForRemove(root, path, ['config'])).toEqual([]);
    rmSync(join(path, 'config', 'link'));
    symlinkSync(targetB, join(path, 'config', 'link'), 'junction');
    expect(await listIgnoredForRemove(root, path, ['config'])).toEqual(['config/']);
    rmSync(join(path, 'config', 'link'));
    mkdirSync(join(path, 'config', 'link'));
    expect(await listIgnoredForRemove(root, path, ['config'])).toEqual(['config/']);
  });

  it('a file over one chunk that differs after the first chunk is listed', async () => {
    const { root, path } = await ignoredSetup(['*.bin']);
    const data = Buffer.alloc(70 * 1024, 7);
    writeFileSync(join(root, 'cache.bin'), data);
    await copyIntoWorktree(root, path, ['cache.bin']);
    expect(await listIgnoredForRemove(root, path, ['cache.bin'])).toEqual([]);
    data[data.length - 1] = 8;
    writeFileSync(join(path, 'cache.bin'), data);
    expect(await listIgnoredForRemove(root, path, ['cache.bin'])).toEqual(['cache.bin']);
  });
});
