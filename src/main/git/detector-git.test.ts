import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pathOf } from '../exe-on-path';
import { createTempRepo, git, removeDir, type TempRepo } from '../test-helpers/temp-repo';
import { createDetectorGit } from './detector-git';
import { findGitOnPath } from './git';
import { createGitRunner, ensureEmptyDir } from './runner';
import { ownGlobalConfig, realGitExec } from './test-helpers/git-exec';

const READ_ONLY = [
  ['ls-files'],
  ['symbolic-ref'],
  ['config', '--get'],
  ['config', '-z', '--get'],
  ['config', '-z', '--get-regexp'],
  ['config', '-z', '--get-all'],
];

describe('createDetectorGit on a temp repository', () => {
  let repo: TempRepo;
  let base: string;
  let global: { dir: string; file: string };
  let exec: ReturnType<typeof realGitExec>;
  let detector: ReturnType<typeof createDetectorGit>;

  beforeAll(async () => {
    repo = await createTempRepo({ withRemote: true });
    mkdirSync(join(repo.root, 'dist', 'assets'), { recursive: true });
    writeFileSync(join(repo.root, 'dist', 'assets', 'app.js'), 'console.log(1);\n');
    mkdirSync(join(repo.root, 'build'));
    writeFileSync(join(repo.root, 'build', 'out.txt'), 'untracked\n');
    git(repo.root, ['add', 'dist']);
    git(repo.root, ['commit', '--quiet', '-m', 'add dist']);
    git(repo.root, ['switch', '--quiet', '-c', 'upload-fix']);
    git(repo.root, ['push', '--quiet', '-u', 'origin', 'upload-fix']);
    git(repo.root, ['config', 'push.default', 'current']);
    git(repo.root, ['config', 'alias.nuke', 'reset --hard']);
    git(repo.root, ['config', 'alias.wipe', '!rm -rf ../acme-web']);
    base = mkdtempSync(join(tmpdir(), 'orchtopus-detgit-'));
    const hooksDir = join(base, 'no-hooks');
    await ensureEmptyDir(hooksDir);
    global = ownGlobalConfig();
    exec = realGitExec(global.file);
    const runner = createGitRunner({
      exe: findGitOnPath(pathOf(process.env)) ?? 'git',
      hooksDir,
      exec,
    });
    detector = createDetectorGit(runner);
  });

  afterAll(async () => {
    await repo.cleanup();
    await removeDir(base);
    await removeDir(global.dir);
  });

  it('tells whether tracked files lie below a folder', async () => {
    expect(await detector.hasTrackedBelow(repo.root, 'dist')).toBe(true);
    expect(await detector.hasTrackedBelow(repo.root, join(repo.root, 'dist'))).toBe(true);
    expect(await detector.hasTrackedBelow(repo.root, 'build')).toBe(false);
    expect(await detector.hasTrackedBelow(join(repo.root, 'dist'), 'assets')).toBe(true);
  });

  it('reads the current branch, its upstream, push.default and aliases', async () => {
    expect(await detector.currentBranch(repo.root)).toEqual({ kind: 'branch', name: 'upload-fix' });
    expect(await detector.upstreamBranch(repo.root, 'upload-fix')).toBe('origin/upload-fix');
    expect(await detector.upstreamBranch(repo.root, 'main')).toBe('origin/main');
    expect(await detector.upstreamBranch(repo.root, 'image-resize')).toBe('');
    expect(await detector.pushDefault(repo.root)).toBe('current');
    expect(await detector.aliases(repo.root)).toEqual({
      nuke: 'reset --hard',
      wipe: '!rm -rf ../acme-web',
    });
  });

  it('C1: reads every push.pushOption value; none is an empty list', async () => {
    expect(await detector.pushOptions(repo.root)).toEqual([]);
    git(repo.root, ['config', '--add', 'push.pushOption', 'ci.skip']);
    git(repo.root, ['config', '--add', 'push.pushOption', 'merge_request.create']);
    try {
      expect(await detector.pushOptions(repo.root)).toEqual(['ci.skip', 'merge_request.create']);
    } finally {
      git(repo.root, ['config', '--unset-all', 'push.pushOption']);
    }
  });

  it('reads a detached HEAD', async () => {
    const head = git(repo.root, ['rev-parse', 'HEAD']);
    git(repo.root, ['switch', '--quiet', '--detach', head]);
    try {
      expect(await detector.currentBranch(repo.root)).toEqual({ kind: 'detached' });
    } finally {
      git(repo.root, ['switch', '--quiet', 'upload-fix']);
    }
  });

  it('push.default unset is simple and no alias is an empty map', async () => {
    const plain = await createTempRepo();
    try {
      expect(await detector.pushDefault(plain.root)).toBe('simple');
      expect(await detector.aliases(plain.root)).toEqual({});
    } finally {
      await plain.cleanup();
    }
  });

  it('gives null on a folder that is not a repository and on git failures', async () => {
    const none = mkdtempSync(join(tmpdir(), 'orchtopus-norepo-'));
    try {
      expect(await detector.hasTrackedBelow(none, 'dist')).toBeNull();
      expect(await detector.currentBranch(none)).toBeNull();
      expect(await detector.upstreamBranch(none, 'main')).toBe('');
      expect(await detector.pushDefault(none)).toBe('simple');
      // Deviation 3: git applies the user's global aliases outside a repository too; the
      // test's own global config has none, so the map is empty rather than null.
      expect(await detector.aliases(none)).toEqual({});
    } finally {
      await removeDir(none);
    }

    const failing = createDetectorGit({
      exe: 'git.exe',
      run: () =>
        Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: failed', timedOut: false }),
    });
    expect(await failing.hasTrackedBelow(repo.root, 'dist')).toBeNull();
    expect(await failing.currentBranch(repo.root)).toBeNull();
    expect(await failing.upstreamBranch(repo.root, 'main')).toBeNull();
    expect(await failing.pushDefault(repo.root)).toBeNull();
    expect(await failing.aliases(repo.root)).toBeNull();
    expect(await failing.pushOptions(repo.root)).toBe('unreadable');
  });

  it('makes read-only git calls only', () => {
    expect(exec.calls.length).toBeGreaterThan(0);
    for (const call of exec.calls) {
      const sub = call.args.slice(call.args.indexOf('--no-optional-locks') + 1);
      // The runner's config probe is a config read too.
      const own = sub.filter(
        (a) => !a.startsWith('-c') && !a.startsWith('filter.') && !a.startsWith('hook.'),
      );
      const ok =
        READ_ONLY.some((prefix) => prefix.every((p, i) => own[i] === p)) ||
        (own[0] === 'config' && own.includes('--show-scope'));
      expect(ok, own.join(' ')).toBe(true);
    }
  });
});
