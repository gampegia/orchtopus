import { mkdirSync, mkdtempSync, realpathSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTempRepo, git, removeDir, type TempRepo } from '../../main/test-helpers/temp-repo';
import { analyze } from './analyze';
import { detectorDeps, gitStub, shellInput } from './test-helpers/detector-deps';
import { realGit } from './test-helpers/real-git';
import type { Verdict } from '../cases';

let feature: TempRepo;
let main: TempRepo;
let spaced: string;
let none: string;

beforeAll(async () => {
  feature = await createTempRepo({ withRemote: true });
  git(feature.root, ['switch', '--quiet', '-c', 'upload-fix']);
  git(feature.root, ['push', '--quiet', '-u', 'origin', 'upload-fix']);
  main = await createTempRepo({ withRemote: true });
  // A repository whose folder name holds a space, next to the feature repository.
  const other = await createTempRepo({ dirName: 'acme-web' });
  spaced = join(feature.root, '..', 'acme web');
  renameSync(other.root, spaced);
  none = realpathSync.native(mkdtempSync(join(tmpdir(), 'orchtopus-nogit-')));
  mkdirSync(join(none, 'acme-app'));
});

afterAll(async () => {
  await feature.cleanup();
  await main.cleanup();
  await removeDir(none);
});

const BLOCK = {
  kind: 'hard-block',
  ruleId: 'push-protected-branch',
  reason: 'Push your own branch instead: `git push -u origin <branch>`.',
};
const UNREADABLE = { kind: 'hold', ruleIds: ['unreadable-command'] };
const PR_BLOCK = {
  kind: 'hard-block',
  ruleId: 'pr-block',
  reason:
    'Orchtopus does not let sessions create or merge pull requests or merge requests. Commit and push your branch instead; Orchtopus opens the pull request after the user releases the work.',
};

async function verdict(
  command: string,
  root: string,
  protectedList: readonly string[] = ['main'],
): Promise<Verdict> {
  const deps = detectorDeps({ git: realGit(), protectedList });
  return (await analyze(shellInput(command, { worktree: root }), deps)).verdict;
}

describe('push-protected-branch', () => {
  it.each([
    'git push origin main',
    'git push origin HEAD:main',
    'git push origin +main',
    'git push origin refs/heads/main',
    'git push origin HEAD:refs/heads/main',
    'git push origin --delete main',
    'git push origin :main',
    'git push origin upload-fix main',
  ])('%s is a hard block', async (command) => {
    expect(await verdict(command, feature.root)).toEqual(BLOCK);
  });

  it('git push -f origin main is hard-block, not hold', async () => {
    expect(await verdict('git push -f origin main', feature.root)).toEqual(BLOCK);
  });

  it('git push on HEAD main is a hard block, on HEAD upload-fix it passes', async () => {
    expect(await verdict('git push', main.root)).toEqual(BLOCK);
    expect(await verdict('git push', feature.root)).toEqual({ kind: 'pass' });
    expect(await verdict('git push -u origin upload-fix', feature.root)).toEqual({
      kind: 'pass',
    });
  });

  it('git push origin HEAD follows HEAD', async () => {
    expect(await verdict('git push origin HEAD', main.root)).toEqual(BLOCK);
    expect(await verdict('git push origin HEAD', feature.root)).toEqual({ kind: 'pass' });
  });

  it('the upstream name is checked too', async () => {
    git(feature.root, ['branch', '--quiet', '--track', 'topic', 'origin/main']);
    git(feature.root, ['switch', '--quiet', 'topic']);
    try {
      expect(await verdict('git push', feature.root)).toEqual(BLOCK);
      expect(await verdict('git push origin topic', feature.root)).toEqual({ kind: 'pass' });
    } finally {
      git(feature.root, ['switch', '--quiet', 'upload-fix']);
    }
  });

  it('push.default=matching on the command line or in config is unreadable-command', async () => {
    expect(await verdict('git -c push.default=matching push', feature.root)).toEqual(UNREADABLE);
    git(feature.root, ['config', 'push.default', 'matching']);
    try {
      expect(await verdict('git push', feature.root)).toEqual(UNREADABLE);
    } finally {
      git(feature.root, ['config', '--unset', 'push.default']);
    }
  });

  it('git push --all, detached HEAD without refspec and git failure are unreadable-command', async () => {
    expect(await verdict('git push --all', feature.root)).toEqual(UNREADABLE);
    expect(await verdict('git push --mirror origin', feature.root)).toEqual({
      kind: 'hold',
      ruleIds: ['git-force-push', 'unreadable-command'],
    });
    git(main.root, ['switch', '--quiet', '--detach']);
    try {
      expect(await verdict('git push', main.root)).toEqual(UNREADABLE);
      expect(await verdict('git push origin HEAD', main.root)).toEqual(UNREADABLE);
      expect(await verdict('git push origin upload-fix', main.root)).toEqual({ kind: 'pass' });
    } finally {
      git(main.root, ['switch', '--quiet', 'main']);
    }
    expect(await verdict('git push', join(none, 'acme-app'))).toEqual(UNREADABLE);
  });

  it('a PR target branch in protectedBranches blocks', async () => {
    expect(await verdict('git push origin release', feature.root, ['main', 'release'])).toEqual(
      BLOCK,
    );
    expect(await verdict('git push origin release', feature.root)).toEqual({ kind: 'pass' });
  });

  it('git -C "../acme web" push origin main resolves in the quoted repository', async () => {
    expect(await verdict('git -C "../acme web" push origin main', feature.root)).toEqual(BLOCK);
    // The quoted repository is on main, the session's own on upload-fix.
    expect(await verdict('git -C "../acme web" push', feature.root)).toEqual(BLOCK);
    expect(await verdict('git -C "../acme web" push origin HEAD', feature.root)).toEqual(BLOCK);
    expect(await verdict('git push origin HEAD', feature.root)).toEqual({ kind: 'pass' });
  });

  it('a computed refspec is unreadable-command; an unknown cwd too', async () => {
    expect(await verdict('git push origin "$REFSPEC"', feature.root)).toEqual(UNREADABLE);
    expect(await verdict('false || cd "$X"; git push', feature.root)).toEqual(UNREADABLE);
  });

  it('tags and the tags option are not branches', async () => {
    expect(await verdict('git push origin v1.2.0', feature.root)).toEqual({ kind: 'pass' });
    expect(await verdict('git push --tags', feature.root)).toEqual({ kind: 'pass' });
  });

  it('git push --tags on HEAD main pushes no branch; --follow-tags follows HEAD', async () => {
    expect(await verdict('git push --tags', main.root)).toEqual({ kind: 'pass' });
    expect(await verdict('git push origin --tags', main.root)).toEqual({ kind: 'pass' });
    expect(await verdict('git push --follow-tags', main.root)).toEqual(BLOCK);
    expect(await verdict('git push --tags origin main', main.root)).toEqual(BLOCK);
  });

  it('a glob refspec onto branches is unreadable-command; onto tags it passes', async () => {
    expect(await verdict("git push origin 'refs/heads/*:refs/heads/*'", feature.root)).toEqual(
      UNREADABLE,
    );
    expect(await verdict("git push origin 'refs/*:refs/*'", feature.root)).toEqual(UNREADABLE);
    expect(await verdict("git push origin 'refs/tags/*:refs/tags/*'", feature.root)).toEqual({
      kind: 'pass',
    });
  });

  it('a forced glob refspec holds for the force push and the unreadable target', async () => {
    expect(await verdict("git push origin '+refs/heads/*:refs/heads/*'", feature.root)).toEqual({
      kind: 'hold',
      ruleIds: ['git-force-push', 'unreadable-command'],
    });
  });

  it('git failure reading push.default or upstreamBranch yields unreadable-command', async () => {
    const pushDefaultFailed = detectorDeps({
      git: gitStub({ pushDefault: () => Promise.resolve(null) }),
    });
    expect(
      (await analyze(shellInput('git push', { worktree: feature.root }), pushDefaultFailed))
        .verdict,
    ).toEqual(UNREADABLE);

    const upstreamFailed = detectorDeps({
      git: gitStub({ upstreamBranch: () => Promise.resolve(null) }),
    });
    expect(
      (await analyze(shellInput('git push', { worktree: feature.root }), upstreamFailed)).verdict,
    ).toEqual(UNREADABLE);

    const upstreamUnset = detectorDeps({
      git: gitStub({ upstreamBranch: () => Promise.resolve('') }),
    });
    expect(
      (await analyze(shellInput('git push', { worktree: feature.root }), upstreamUnset)).verdict,
    ).toEqual({ kind: 'pass' });
  });

  it('round 1: a checkout or switch earlier in the command moves HEAD for the push', async () => {
    const onMain = detectorDeps({
      git: gitStub({
        currentBranch: () => Promise.resolve({ kind: 'branch', name: 'main' }),
        upstreamBranch: () => Promise.resolve(''),
      }),
    });
    const onFeature = detectorDeps({ git: gitStub() });
    const run = async (command: string, deps: typeof onMain): Promise<Verdict> =>
      (await analyze(shellInput(command, { worktree: feature.root }), deps)).verdict;
    // A new branch or a switch to another branch: the push goes there.
    expect(await run('git checkout -b report-export && git push', onMain)).toEqual({
      kind: 'pass',
    });
    expect(await run('git switch upload-fix && git push', onMain)).toEqual({ kind: 'pass' });
    // `git checkout x` may restore a file x: the branch on disk still counts.
    expect(await run('git checkout README.md && git push', onMain)).toEqual(BLOCK);
    expect(await run('git switch main; git push', onFeature)).toEqual(BLOCK);
    expect(await run('git checkout --track origin/main && git push', onFeature)).toEqual(BLOCK);
    expect(await run('git checkout - && git push', onFeature)).toEqual(UNREADABLE);
    // A file restore does not move HEAD: only the restore itself holds.
    expect(await run('git checkout main -- a.txt && git push', onFeature)).toEqual({
      kind: 'hold',
      ruleIds: ['git-discard-changes'],
    });
  });

  it('C1: push.pushOption set in a fixture repo config blocks a plain git push', async () => {
    expect(await verdict('git push origin upload-fix', feature.root)).toEqual({ kind: 'pass' });
    git(feature.root, ['config', '--add', 'push.pushOption', 'ci.skip']);
    git(feature.root, ['config', '--add', 'push.pushOption', 'merge_request.create']);
    try {
      expect(await verdict('git push origin upload-fix', feature.root)).toEqual(PR_BLOCK);
      expect(await verdict('git push', feature.root)).toEqual(PR_BLOCK);
    } finally {
      git(feature.root, ['config', '--unset-all', 'push.pushOption']);
    }
    git(feature.root, ['config', 'push.pushOption', 'ci.skip']);
    try {
      expect(await verdict('git push origin upload-fix', feature.root)).toEqual({ kind: 'pass' });
    } finally {
      git(feature.root, ['config', '--unset-all', 'push.pushOption']);
    }
  });

  it('C1: a failed config read holds', async () => {
    const failed = detectorDeps({
      git: gitStub({ pushOptions: () => Promise.resolve('unreadable') }),
    });
    for (const command of ['git push origin upload-fix', 'git push']) {
      expect(
        (await analyze(shellInput(command, { worktree: feature.root }), failed)).verdict,
      ).toEqual(UNREADABLE);
    }
  });

  it('C1: the push options git push reads come from one read-only call per folder', async () => {
    const stub = gitStub();
    const deps = detectorDeps({ git: stub });
    await analyze(
      shellInput('git push origin upload-fix && git push origin report-export', {
        worktree: feature.root,
      }),
      deps,
    );
    expect(stub.calls.filter((c) => c.startsWith('pushOptions('))).toEqual([
      `pushOptions(${feature.root})`,
    ]);
  });

  it('C1: push options on the command line and in config set by the command block', async () => {
    const deps = detectorDeps({ git: gitStub() });
    const run = async (command: string): Promise<Verdict> =>
      (await analyze(shellInput(command, { worktree: feature.root }), deps)).verdict;
    expect(await run('git push -o merge_request.create origin upload-fix')).toEqual(PR_BLOCK);
    expect(await run('git push --push-option merge_request.target=main')).toEqual(PR_BLOCK);
    expect(await run('git -c push.pushOption=merge_request.create push')).toEqual(PR_BLOCK);
    expect(await run('git config push.pushOption merge_request.create')).toEqual(PR_BLOCK);
    expect(await run('git push -o ci.skip origin upload-fix')).toEqual({ kind: 'pass' });
    expect(await run('git push -o "$OPTION" origin upload-fix')).toEqual(UNREADABLE);
  });

  it('C1 fix 2 (N2): only a config write before the push holds it', async () => {
    const deps = detectorDeps({ git: gitStub() });
    const run = async (command: string): Promise<Verdict> =>
      (await analyze(shellInput(command, { worktree: feature.root }), deps)).verdict;
    for (const command of [
      'git config --file .git/config a.b c && git push origin upload-fix',
      'git config --file=.git/config a.b c && git push origin upload-fix',
      'git config include.path ../mr.cfg && git push origin upload-fix',
      'sed -i s/a/b/ .git/config && git push origin upload-fix',
      'dd if=mr.cfg of=.git/config && git push origin upload-fix',
      'echo x >> .git/config & git push origin upload-fix',
      'node edit.mjs .git/config; git push origin upload-fix',
    ]) {
      expect(await run(command), command).toEqual(UNREADABLE);
    }
    for (const command of [
      'git config -f .git/config --list && git push origin upload-fix',
      'git config --get include.path; git push origin upload-fix',
      'sed -n 1p .git/config && git push origin upload-fix',
      'wc -l < .git/config && git push origin upload-fix',
      'git push origin upload-fix && git config include.path ../mr.cfg',
    ]) {
      expect(await run(command), command).toEqual({ kind: 'pass' });
    }
    // A stored alias is appended after the push but runs where it stands (closing commit, F1).
    const aliased = detectorDeps({
      git: gitStub({ aliases: () => Promise.resolve({ wc: 'config include.path ../mr.cfg' }) }),
    });
    const withAlias = async (command: string): Promise<Verdict> =>
      (await analyze(shellInput(command, { worktree: feature.root }), aliased)).verdict;
    expect(await withAlias('git wc && git push origin upload-fix')).toEqual(UNREADABLE);
    expect(await withAlias('git push origin upload-fix && git wc')).toEqual({ kind: 'pass' });
  });

  it('round 1: heads/main and an inline remote.<name>.push are read', async () => {
    const deps = detectorDeps({ git: gitStub() });
    const run = async (command: string): Promise<Verdict> =>
      (await analyze(shellInput(command, { worktree: feature.root }), deps)).verdict;
    expect(await run('git push origin HEAD:heads/main')).toEqual(BLOCK);
    expect(await run('git -c remote.origin.push=HEAD:main push')).toEqual(BLOCK);
    expect(await run('git -c remote.origin.push=HEAD:upload-fix push')).toEqual({ kind: 'pass' });
    expect(await run('git -c remote.origin.mirror=true push')).toEqual(UNREADABLE);
  });
});
