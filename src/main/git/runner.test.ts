import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pathOf } from '../exe-on-path';
import { createTempRepo, git, removeDir, type TempRepo } from '../test-helpers/temp-repo';
import { DEFAULT_GIT_TIMEOUT_MS, findGitOnPath, GIT_CONFIG_ARGS, GitMissingError } from './git';
import {
  createGitRunner,
  ensureEmptyDir,
  gitPosture,
  resolveGitExe,
  type GitExec,
  type GitRunner,
} from './runner';
import { ownGlobalConfig, realGitExec, type RecordedCall } from './test-helpers/git-exec';
import { GIT_REQUIRED_ARGS } from '../process/spawn';

const HOOKS = 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus\\bin\\no-hooks';

/** A fake exec that records every request and answers with `answer`. */
function fakeExec(answer: Partial<Awaited<ReturnType<GitExec>>> = {}): GitExec & {
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const exec: GitExec = (req) => {
    calls.push({
      args: req.args,
      cwd: req.cwd,
      extraEnv: req.extraEnv,
      timeoutMs: req.timeoutMs,
      label: req.label,
    });
    return Promise.resolve({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      notFound: false,
      ...answer,
    });
  };
  return Object.assign(exec, { calls });
}

describe('gitPosture', () => {
  it('posture prefix and extraEnv equal the golden values', () => {
    const posture = gitPosture({ hooksDir: HOOKS });
    expect(posture.prefix).toEqual([
      '-c',
      'core.longpaths=true',
      '-c',
      'core.askPass=',
      '-c',
      `core.hooksPath=${HOOKS}`,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'protocol.ext.allow=never',
      '--no-optional-locks',
    ]);
    expect(posture.extraEnv).toEqual({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
  });

  it('starts with GIT_CONFIG_ARGS and carries every GIT_REQUIRED_ARGS entry of the registry', () => {
    const { prefix } = gitPosture({ hooksDir: HOOKS });
    expect(prefix.slice(0, GIT_CONFIG_ARGS.length)).toEqual([...GIT_CONFIG_ARGS]);
    const values = prefix.filter((a, i) => a.startsWith('--') || prefix[i - 1] === '-c');
    expect(values.map((v) => (v.startsWith('core.hooksPath=') ? 'core.hooksPath=' : v))).toEqual([
      ...GIT_REQUIRED_ARGS,
    ]);
  });
});

describe('createGitRunner with a fake exec', () => {
  // A cwd that is not a repository: the filter-driver probe finds no git dir and does not run.
  const cwd = tmpdir();

  it('exec receives extraEnv with exactly GIT_OPTIONAL_LOCKS=0 and GIT_TERMINAL_PROMPT=0 and no other env', async () => {
    const exec = fakeExec();
    const runner = createGitRunner({ exe: 'C:\\Git\\cmd\\git.exe', hooksDir: HOOKS, exec });
    await runner.run(['status'], { cwd, label: 'test' });
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0]?.extraEnv).toEqual({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
  });

  it('adds --no-ext-diff --no-textconv to diff, log, show and stash show only', async () => {
    const exec = fakeExec();
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    const prefix = gitPosture({ hooksDir: HOOKS }).prefix;
    for (const sub of ['diff', 'log', 'show']) {
      await runner.run([sub, '--stat', 'HEAD'], { cwd, label: sub });
    }
    await runner.run(['stash', 'show', '--numstat'], { cwd, label: 'stash' });
    await runner.run(['stash', 'list'], { cwd, label: 'stash' });
    for (const sub of ['status', 'rev-list', 'ls-files']) {
      await runner.run([sub, '--stat'], { cwd, label: sub });
    }
    const tails = exec.calls.map((c) => c.args.slice(prefix.length));
    expect(tails).toEqual([
      ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'],
      ['log', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'],
      ['show', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'],
      ['stash', 'show', '--no-ext-diff', '--no-textconv', '--numstat'],
      ['stash', 'list'],
      ['status', '--stat'],
      ['rev-list', '--stat'],
      ['ls-files', '--stat'],
    ]);
  });

  it('every call reaches exec with the prefix, a label and a timeout', async () => {
    const exec = fakeExec();
    const runner = createGitRunner({ exe: 'C:\\Git\\cmd\\git.exe', hooksDir: HOOKS, exec });
    await runner.run(['status'], { cwd, label: 'blast' });
    await runner.run(['log', '-1'], { cwd, label: 'detector', timeoutMs: 1500 });
    const prefix = gitPosture({ hooksDir: HOOKS }).prefix;
    expect(runner.exe).toBe('C:\\Git\\cmd\\git.exe');
    for (const call of exec.calls) {
      expect(call.args.slice(0, prefix.length)).toEqual(prefix);
      expect(call.label).not.toBe('');
      expect(call.timeoutMs).toBeGreaterThan(0);
      expect(call.cwd).toBe(cwd);
    }
    expect(exec.calls.map((c) => c.label)).toEqual(['blast', 'detector']);
    expect(exec.calls[0]?.timeoutMs).toBe(DEFAULT_GIT_TIMEOUT_MS);
    expect(exec.calls[1]?.timeoutMs).toBe(1500);
  });

  it('empties local filter drivers only, probing once per config mtime', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-fakerepo-'));
    mkdirSync(join(repoDir, '.git'));
    const configFile = join(repoDir, '.git', 'config');
    writeFileSync(configFile, '[core]\n');
    const probeOut = [
      'system\tfilter.lfs.clean git-lfs clean -- %f',
      'system\tfilter.lfs.process git-lfs filter-process',
      'local\tfilter.demo.clean C:/tools/clean.sh --mode=a.b',
      'local\tfilter.demo.required true',
      'worktree\tfilter.two.part.smudge cat',
    ].join('\n');
    const exec = fakeExec({ stdout: probeOut });
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    const probes = exec.calls.filter((c) => c.args.includes('--show-scope'));
    expect(probes).toHaveLength(1);
    const status = exec.calls.filter((c) => c.args.at(-1) === 'status');
    expect(status).toHaveLength(2);
    const prefix = gitPosture({ hooksDir: HOOKS }).prefix;
    const drivers = (name: string): string[] =>
      ['clean', 'smudge', 'process']
        .flatMap((k) => ['-c', `filter.${name}.${k}=`])
        .concat(['-c', `filter.${name}.required=false`]);
    expect(status[0]?.args).toEqual([
      ...prefix,
      ...drivers('demo'),
      ...drivers('two.part'),
      'status',
    ]);
    // A changed config file is probed again.
    const later = new Date(Date.now() + 120_000);
    utimesSync(configFile, later, later);
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    expect(exec.calls.filter((c) => c.args.includes('--show-scope'))).toHaveLength(2);
    await removeDir(repoDir);
  });

  it('a failed filter probe is the result; the command does not run', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-fakerepo-'));
    mkdirSync(join(repoDir, '.git'));
    writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
    const exec = fakeExec({ code: 128, stderr: 'fatal: bad config' });
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    const res = await runner.run(['status'], { cwd: repoDir, label: 'test' });
    expect(res.code).toBe(128);
    expect(exec.calls).toHaveLength(1);
    await removeDir(repoDir);
  });

  it('a timeout gives timedOut=true and code -1', async () => {
    const exec = fakeExec({ code: null, timedOut: true, stdout: 'part' });
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    const res = await runner.run(['status'], { cwd, label: 'test', timeoutMs: 10 });
    expect(res.timedOut).toBe(true);
    expect(res.code).toBe(-1);
  });

  it('missing git gives a plain error', async () => {
    const exec = fakeExec({ code: null, notFound: true });
    const runner = createGitRunner({ exe: 'C:\\missing\\git.exe', hooksDir: HOOKS, exec });
    await expect(runner.run(['status'], { cwd, label: 'test' })).rejects.toThrow(GitMissingError);
    await expect(runner.run(['status'], { cwd, label: 'test' })).rejects.toThrow(
      /Git was not found/,
    );
  });
});

describe('resolveGitExe', () => {
  it('resolveGitExe skips relative, empty and avoided entries', () => {
    const present = new Set(
      [
        'C:\\work\\acme-app\\bin\\git.exe',
        'tools\\git.exe',
        '.\\git.exe',
        'C:\\Program Files\\Git\\cmd\\git.exe',
      ].map((p) => p.toLowerCase()),
    );
    const exists = (file: string): boolean => present.has(file.toLowerCase());
    const pathValue = [
      '',
      '.',
      'tools',
      'C:\\work\\acme-app\\bin',
      '"C:\\Program Files\\Git\\cmd"',
    ].join(';');
    expect(resolveGitExe({ pathValue, exists, avoid: ['C:\\work\\acme-app'] })).toBe(
      'C:\\Program Files\\Git\\cmd\\git.exe',
    );
    expect(resolveGitExe({ pathValue, exists })).toBe('C:\\work\\acme-app\\bin\\git.exe');
    expect(
      resolveGitExe({
        pathValue: 'C:\\WORK\\ACME-APP\\bin',
        exists,
        avoid: ['c:\\work\\acme-app\\'],
      }),
    ).toBeNull();
    expect(resolveGitExe({ pathValue: '', exists })).toBeNull();
  });
});

describe('ensureEmptyDir', () => {
  it('creates the folder and deletes anything inside', async () => {
    const base = mkdtempSync(join(tmpdir(), 'orchtopus-nohooks-'));
    const dir = join(base, 'bin', 'no-hooks');
    await ensureEmptyDir(dir);
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(join(dir, 'post-checkout'), '#!/bin/sh\n');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'x'), 'x');
    await ensureEmptyDir(dir);
    expect(readdirSync(dir)).toEqual([]);
    await removeDir(base);
  });
});

describe('the posture on a real repository', () => {
  let repo: TempRepo;
  let hooksBase: string;
  let hooksDir: string;
  let global: { dir: string; file: string };
  let runner: GitRunner;
  let markers: string;
  const gitExe = findGitOnPath(pathOf(process.env)) ?? 'git';
  const slash = (p: string): string => p.replaceAll('\\', '/');

  /** A plain git call without the runner (the control run), with the same global config. */
  function controlGit(args: readonly string[]): void {
    git(repo.root, ['-c', `include.path=${slash(global.file)}`, ...args]);
  }

  /** A shell script that writes `marker`; a filter also passes stdin through. */
  function script(name: string, marker: string, filter = true): string {
    const file = join(markers, name);
    const tail = filter ? 'cat\n' : '';
    writeFileSync(file, `#!/bin/sh\necho ran > "${slash(join(markers, marker))}"\n${tail}`);
    return slash(file);
  }

  /** Makes a committed file look changed to git (same content, new mtime). */
  function touch(file: string): void {
    const later = new Date(Date.now() + 60_000);
    utimesSync(file, later, later);
  }

  beforeAll(async () => {
    repo = await createTempRepo();
    hooksBase = mkdtempSync(join(tmpdir(), 'orchtopus-nohooks-'));
    hooksDir = join(hooksBase, 'no-hooks');
    await ensureEmptyDir(hooksDir);
    markers = mkdtempSync(join(tmpdir(), 'orchtopus-markers-'));
    global = ownGlobalConfig();
    runner = createGitRunner({ exe: gitExe, hooksDir, exec: realGitExec(global.file) });
  });

  afterAll(async () => {
    await repo.cleanup();
    await removeDir(hooksBase);
    await removeDir(markers);
    await removeDir(global.dir);
  });

  it('a repository core.fsmonitor command does not run', async () => {
    git(repo.root, ['config', 'core.fsmonitor', script('fsmonitor.sh', 'fsmonitor-ran', false)]);
    touch(join(repo.root, 'README.md'));
    const res = await runner.run(['status', '--porcelain'], { cwd: repo.root, label: 'test' });
    expect(res.code).toBe(0);
    expect(existsSync(join(markers, 'fsmonitor-ran'))).toBe(false);
    // Control: the same status without the runner runs the command.
    try {
      controlGit(['status', '--porcelain']);
    } catch {
      // git may complain about the hook's output; the marker is what counts.
    }
    expect(existsSync(join(markers, 'fsmonitor-ran'))).toBe(true);
    git(repo.root, ['config', '--unset', 'core.fsmonitor']);
  });

  it('a repository post-checkout hook does not run on worktree add', async () => {
    const hooks = join(repo.root, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'post-checkout'),
      `#!/bin/sh\necho ran > "${slash(join(markers, 'hook-ran'))}"\n`,
    );
    const target = join(markers, 'wt-runner');
    const res = await runner.run(['worktree', 'add', '--quiet', '-b', 'upload-fix', target], {
      cwd: repo.root,
      label: 'test',
    });
    expect(res.code).toBe(0);
    expect(existsSync(join(target, 'README.md'))).toBe(true);
    expect(existsSync(join(markers, 'hook-ran'))).toBe(false);
    controlGit(['worktree', 'add', '--quiet', '-b', 'image-resize', join(markers, 'wt-control')]);
    expect(existsSync(join(markers, 'hook-ran'))).toBe(true);
  });

  it('a local filter driver (clean) does not run on status, also with required=true; a global filter driver stays', async () => {
    writeFileSync(join(repo.root, 'notes.txt'), 'demo notes\n');
    writeFileSync(join(repo.root, 'guide.md'), '# guide\n');
    git(repo.root, ['add', 'notes.txt', 'guide.md']);
    git(repo.root, ['commit', '--quiet', '-m', 'add notes']);
    writeFileSync(join(repo.root, '.gitattributes'), '*.txt filter=demo\n*.md filter=globaldemo\n');
    git(repo.root, ['config', 'filter.demo.clean', script('clean.sh', 'local-clean-ran')]);
    git(repo.root, ['config', 'filter.demo.required', 'true']);
    writeFileSync(
      global.file,
      `[user]\n\tname = Demo\n\temail = demo@example.test\n[filter "globaldemo"]\n\tclean = ${script('global.sh', 'global-clean-ran')}\n`,
    );
    touch(join(repo.root, 'notes.txt'));
    touch(join(repo.root, 'guide.md'));

    const res = await runner.run(['status', '--porcelain'], { cwd: repo.root, label: 'test' });
    expect(res.code).toBe(0);
    expect(existsSync(join(markers, 'local-clean-ran'))).toBe(false);
    expect(existsSync(join(markers, 'global-clean-ran'))).toBe(true);

    // Control: the same status without the runner runs the local driver.
    controlGit(['status', '--porcelain']);
    expect(existsSync(join(markers, 'local-clean-ran'))).toBe(true);
  });
});
