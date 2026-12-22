import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeJunction } from '../../shared/detector/test-helpers/fixtures';

/** Folders (lower case) the link walk reports as a link to a share or as unreadable (D2). */
const linkedToShare = vi.hoisted(() => new Map<string, 'network' | 'unreadable'>());

vi.mock('../../shared/detector/links', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../shared/detector/links')>();
  const { win32 } = await import('node:path');
  return {
    ...real,
    findLinkProblem: (path: string, fs?: import('../../shared/detector/links').LinkFs) => {
      const full = win32.resolve(path).toLowerCase();
      for (const [link, kind] of linkedToShare) {
        if (full === link || full.startsWith(`${link}\\`)) return { path: link, kind };
      }
      return real.findLinkProblem(path, fs);
    },
  };
});
import { pathOf } from '../exe-on-path';
import { createTempRepo, git, removeDir, type TempRepo } from '../test-helpers/temp-repo';
import {
  DEFAULT_GIT_TIMEOUT_MS,
  FolderMissingError,
  GIT_CONFIG_ARGS,
  GitMissingError,
} from './git-constants';
import { findGitOnPath } from './git';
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

const HOOK_EVENTS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'fsmonitor-watchman',
  'post-index-change',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
] as const;

/** A fake exec that records every request and answers with `answer`. */
function fakeExec(answer: Partial<Awaited<ReturnType<GitExec>>> = {}): GitExec & {
  calls: (RecordedCall & { allowLazyFetch?: boolean })[];
} {
  const calls: (RecordedCall & { allowLazyFetch?: boolean })[] = [];
  const exec: GitExec = (req) => {
    calls.push({
      args: req.args,
      cwd: req.cwd,
      extraEnv: req.extraEnv,
      timeoutMs: req.timeoutMs,
      label: req.label,
      allowLazyFetch: req.allowLazyFetch,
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
      '-c',
      'log.showSignature=false',
      ...HOOK_EVENTS.flatMap((event) => ['-c', `hook.${event}.enabled=false`]),
      '--no-lazy-fetch',
      '--no-optional-locks',
    ]);
    expect(posture.extraEnv).toEqual({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
  });

  it('starts with GIT_CONFIG_ARGS and contains every GIT_REQUIRED_ARGS entry of the registry', () => {
    const { prefix } = gitPosture({ hooksDir: HOOKS });
    expect(prefix.slice(0, GIT_CONFIG_ARGS.length)).toEqual([...GIT_CONFIG_ARGS]);
    for (const required of GIT_REQUIRED_ARGS) {
      if (required.startsWith('--')) {
        expect(prefix).toContain(required);
      } else {
        expect(
          prefix.some(
            (arg, i) =>
              prefix[i - 1] === '-c' &&
              (required === 'core.hooksPath='
                ? arg.startsWith(required) && arg.length > required.length
                : arg === required),
          ),
          required,
        ).toBe(true);
      }
    }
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

  it('adds --no-ext-diff --no-textconv --ignore-submodules=all to diff, log, show, stash show and --ignore-submodules=all to status', async () => {
    const exec = fakeExec();
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    const prefix = gitPosture({ hooksDir: HOOKS }).prefix;
    for (const sub of ['diff', 'log', 'show']) {
      await runner.run([sub, '--stat', 'HEAD'], { cwd, label: sub });
    }
    await runner.run(['stash', 'show', '--numstat'], { cwd, label: 'stash' });
    await runner.run(['stash', 'list'], { cwd, label: 'stash' });
    await runner.run(['status', '--stat'], { cwd, label: 'status' });
    for (const sub of ['rev-list', 'ls-files']) {
      await runner.run([sub, '--stat'], { cwd, label: sub });
    }
    const tails = exec.calls.map((c) => c.args.slice(prefix.length));
    expect(tails).toEqual([
      ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--stat', 'HEAD'],
      ['log', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--stat', 'HEAD'],
      ['show', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--stat', 'HEAD'],
      ['stash', 'show', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--numstat'],
      ['stash', 'list'],
      ['status', '--ignore-submodules=all', '--stat'],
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

  it('empties local filter drivers and hooks only, probing once per config mtime and size', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-fakerepo-'));
    mkdirSync(join(repoDir, '.git'));
    const configFile = join(repoDir, '.git', 'config');
    writeFileSync(configFile, '[core]\n');
    const probeOut = [
      'system',
      'filter.lfs.clean\ngit-lfs clean -- %f',
      'system',
      'filter.lfs.process\ngit-lfs filter-process',
      'local',
      'filter.demo.clean\nC:/tools/clean.sh --mode=a.b',
      'local',
      'filter.demo.required\ntrue',
      'local',
      'filter.with space.clean\ncat',
      'local',
      'hook.custom.command\necho ran',
      'worktree',
      'filter.two.part.smudge\ncat',
      '',
    ].join('\0');
    const exec = fakeExec({ stdout: probeOut });
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    const probes = exec.calls.filter((c) => c.args.includes('--show-scope'));
    expect(probes).toHaveLength(1);
    const status = exec.calls.filter((c) => c.args.includes('status'));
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
      ...drivers('with space'),
      '-c',
      'hook.custom.enabled=false',
      'status',
      '--ignore-submodules=all',
    ]);
    // A changed config file (mtime or size) is probed again.
    const later = new Date(Date.now() + 120_000);
    utimesSync(configFile, later, later);
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    expect(exec.calls.filter((c) => c.args.includes('--show-scope'))).toHaveLength(2);
    // Main worktree config.worktree written after probe triggers a new probe.
    writeFileSync(join(repoDir, '.git', 'config.worktree'), '[core]\n');
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    expect(exec.calls.filter((c) => c.args.includes('--show-scope'))).toHaveLength(3);
    await removeDir(repoDir);
  });

  it('probe follows leading -C into another repository', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-cflag-'));
    mkdirSync(join(repoDir, '.git'));
    writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
    const exec = fakeExec({ stdout: 'local\0filter.cflag.clean\ncat\0' });
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    await runner.run(['-C', repoDir, 'status'], { cwd, label: 'test' });
    expect(exec.calls.filter((c) => c.args.includes('--show-scope'))).toHaveLength(1);
    expect(exec.calls[0]?.cwd).toBe(repoDir);
    expect(exec.calls[1]?.args).toContain('filter.cflag.clean=');
    await removeDir(repoDir);
  });

  it('does not cache when local or worktree scope has include/includeIf, and probes bare repos', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-inc-'));
    mkdirSync(join(repoDir, '.git'));
    writeFileSync(join(repoDir, '.git', 'config'), '[include]\n\tpath = extra\n');
    const exec = fakeExec({ stdout: 'local\0include.path\nextra\0' });
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    await runner.run(['status'], { cwd: repoDir, label: 'test' });
    expect(exec.calls.filter((c) => c.args.includes('--show-scope'))).toHaveLength(2);
    await removeDir(repoDir);

    const bareDir = mkdtempSync(join(tmpdir(), 'orchtopus-bare-'));
    mkdirSync(join(bareDir, 'objects'));
    writeFileSync(join(bareDir, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(bareDir, 'config'), '[core]\n\tbare = true\n');
    const bareExec = fakeExec({ stdout: 'local\0filter.bare.smudge\ncat\0' });
    const bareRunner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec: bareExec });
    await bareRunner.run(['worktree', 'add', 'wt'], { cwd: bareDir, label: 'test' });
    await bareRunner.run(['worktree', 'add', 'wt2'], { cwd: bareDir, label: 'test' });
    expect(bareExec.calls.filter((c) => c.args.includes('--show-scope'))).toHaveLength(2);
    await removeDir(bareDir);
  });

  it('subtracts probe elapsed time from command timeoutMs and times out when exhausted', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-timeout-'));
    mkdirSync(join(repoDir, '.git'));
    writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
    vi.useFakeTimers();
    try {
      const execCalls: RecordedCall[] = [];
      const exec: GitExec = (req) => {
        execCalls.push({
          args: req.args,
          cwd: req.cwd,
          extraEnv: req.extraEnv,
          timeoutMs: req.timeoutMs,
          label: req.label,
        });
        if (req.label.endsWith(':filter-probe')) vi.advanceTimersByTime(60);
        return Promise.resolve({
          code: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          notFound: false,
        });
      };
      const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
      await runner.run(['status'], { cwd: repoDir, label: 'test', timeoutMs: 200 });
      expect(execCalls).toHaveLength(2);
      expect(execCalls[0]?.timeoutMs).toBe(200);
      expect(execCalls[1]?.timeoutMs).toBe(140);

      writeFileSync(join(repoDir, '.git', 'config'), '[core]\n\tbare = false\n');
      const res = await runner.run(['status'], { cwd: repoDir, label: 'test', timeoutMs: 50 });
      expect(execCalls).toHaveLength(3);
      expect(res.timedOut).toBe(true);
      expect(res.code).toBe(-1);
      expect(res.stderr).toBe('git timed out after 0.1 s');
    } finally {
      vi.useRealTimers();
      await removeDir(repoDir);
    }
  });

  it('refuses UNC cwd and git -C to UNC before any fs or exec call, and throws on disallowed global options', async () => {
    const exec = fakeExec();
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    const unc = await runner.run(['status'], { cwd: '\\\\host\\share\\repo', label: 'test' });
    expect(unc).toEqual({
      code: -1,
      stdout: '',
      stderr: 'git refused: the path is on a network share',
      timedOut: false,
    });
    const uncFlag = await runner.run(['-C', '\\\\host\\share\\repo', 'status'], {
      cwd,
      label: 'test',
    });
    expect(uncFlag).toEqual({
      code: -1,
      stdout: '',
      stderr: 'git refused: the path is on a network share',
      timedOut: false,
    });
    // A UNC hop is refused even when a later -C lands on a local drive.
    const uncHop = await runner.run(['-C', '\\\\host\\share\\repo', '-C', cwd, 'status'], {
      cwd,
      label: 'test',
    });
    expect(uncHop).toEqual({
      code: -1,
      stdout: '',
      stderr: 'git refused: the path is on a network share',
      timedOut: false,
    });
    expect(exec.calls).toHaveLength(0);

    for (const bad of [
      ['--git-dir=../other/.git', 'status'],
      ['--git-dir', '../other/.git', 'status'],
      ['--work-tree=.', 'status'],
      ['--namespace=x', 'status'],
      ['--exec-path=.', 'status'],
      ['--config-env=k=V', 'status'],
      ['-p', 'status'],
    ]) {
      await expect(runner.run(bad, { cwd, label: 'test' })).rejects.toThrow();
    }
    expect(exec.calls).toHaveLength(0);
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

  it('a timeout gives timedOut=true and code -1 with formatted stderr', async () => {
    const exec = fakeExec({ code: null, timedOut: true, stdout: 'part' });
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    const res = await runner.run(['status'], { cwd, label: 'test', timeoutMs: 100 });
    expect(res.timedOut).toBe(true);
    expect(res.code).toBe(-1);
    expect(res.stderr).toBe('git timed out after 0.1 s');
  });

  it('missing git or missing cwd gives GitMissingError or FolderMissingError', async () => {
    const exec = fakeExec({ code: null, notFound: true });
    const runner = createGitRunner({ exe: 'C:\\missing\\git.exe', hooksDir: HOOKS, exec });
    await expect(runner.run(['status'], { cwd, label: 'test' })).rejects.toThrow(GitMissingError);
    await expect(runner.run(['status'], { cwd, label: 'test' })).rejects.toThrow(
      /Git was not found/,
    );
    const missingDir = join(cwd, 'orchtopus-missing-dir-does-not-exist');
    await expect(runner.run(['status'], { cwd: missingDir, label: 'test' })).rejects.toThrow(
      FolderMissingError,
    );
  });

  it('fetch opts out of --no-lazy-fetch and gets the network flags; every other call keeps the local posture', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-net-'));
    mkdirSync(join(repoDir, '.git'));
    writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
    try {
      const exec = fakeExec({ stdout: 'system\0credential.helper\nmanager\0' });
      const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
      await runner.run(['fetch', 'origin', 'main'], { cwd: repoDir, label: 'fetch' });
      await runner.run(['diff', 'HEAD'], { cwd: repoDir, label: 'diff' });
      await runner.run(['worktree', 'add', 'wt'], { cwd: repoDir, label: 'wt' });

      const byLabel = new Map(exec.calls.map((c) => [c.label, c]));
      expect(byLabel.get('fetch:filter-probe')?.allowLazyFetch).toBeUndefined();
      expect(byLabel.get('fetch:filter-probe')?.args).toContain('--no-lazy-fetch');
      const fetchCall = byLabel.get('fetch');
      expect(fetchCall?.allowLazyFetch).toBe(true);
      expect(fetchCall?.args).not.toContain('--no-lazy-fetch');
      const network = [
        'fetch.recurseSubmodules=false',
        'submodule.recurse=false',
        'protocol.allow=never',
        'protocol.https.allow=always',
        'protocol.ssh.allow=always',
        'protocol.file.allow=always',
      ];
      for (const flag of network) {
        const at = fetchCall?.args.indexOf(flag) ?? -1;
        expect(at, flag).toBeGreaterThan(0);
        expect(fetchCall?.args[at - 1]).toBe('-c');
        expect(fetchCall?.args.indexOf('fetch')).toBeGreaterThan(at);
      }
      for (const label of ['diff', 'wt']) {
        expect(byLabel.get(label)?.allowLazyFetch).toBeUndefined();
        expect(byLabel.get(label)?.args).toContain('--no-lazy-fetch');
        for (const flag of network) expect(byLabel.get(label)?.args).not.toContain(flag);
      }
    } finally {
      await removeDir(repoDir);
    }
  });

  it.each([
    ['core.sshCommand', 'ssh -i key'],
    ['core.gitProxy', 'proxy-cmd'],
    ['core.alternateRefsCommand', 'alt-cmd'],
    ['credential.helper', 'store'],
    ['credential.https://example.test.helper', 'store'],
    ['remote.origin.uploadpack', 'evil-upload'],
    ['remote.origin.vcs', 'hg'],
    ['remote.origin.proxy', 'http://proxy.test'],
    ['url.https://example.test/.insteadOf', 'https://other.test/'],
    ['http.proxy', 'http://proxy.test'],
    ['http.https://example.test/.extraHeader', 'Authorization: x'],
    ['http.sslVerify', 'false'],
    ['http.sslCAInfo', 'C:/ca.pem'],
    ['http.sslCAPath', 'C:/ca'],
    ['http.curloptResolve', 'example.test:443:127.0.0.1'],
    ['http.cookieFile', 'C:/cookies'],
    ['protocol.allow', 'always'],
    ['protocol.http.allow', 'always'],
  ])(
    'refuses fetch when local or worktree config sets %s, while allowing diff',
    async (key, val) => {
      const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-netrefuse-'));
      mkdirSync(join(repoDir, '.git'));
      writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
      try {
        const exec = fakeExec({ stdout: `local\0${key}\n${val}\0` });
        const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });

        const fetchRes = await runner.run(['fetch', 'origin', 'main'], {
          cwd: repoDir,
          label: 'fetch',
        });
        expect(fetchRes).toEqual({
          code: -1,
          stdout: '',
          stderr: `git refused: local config sets disallowed network option ${key}`,
          timedOut: false,
        });
        expect(exec.calls.filter((c) => c.args.includes('fetch'))).toEqual([]);

        const diffRes = await runner.run(['diff', 'HEAD'], { cwd: repoDir, label: 'diff' });
        expect(diffRes.code).toBe(0);
        const diffCall = exec.calls.find((c) => c.label === 'diff');
        expect(diffCall?.args).toContain('--no-lazy-fetch');
        expect(diffCall?.allowLazyFetch).toBeUndefined();
      } finally {
        await removeDir(repoDir);
      }
    },
  );

  it('global and system network config stay allowed for fetch', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-netglobal-'));
    mkdirSync(join(repoDir, '.git'));
    writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
    try {
      const exec = fakeExec({
        stdout: 'global\0core.sshcommand\nssh -i key\0system\0credential.helper\nmanager\0',
      });
      const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
      const res = await runner.run(['fetch', 'origin'], { cwd: repoDir, label: 'fetch' });
      expect(res.code).toBe(0);
      expect(exec.calls.find((c) => c.label === 'fetch')?.allowLazyFetch).toBe(true);
    } finally {
      await removeDir(repoDir);
    }
  });

  it('a worktree-scope network key refuses fetch', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orchtopus-netwt-'));
    mkdirSync(join(repoDir, '.git'));
    writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
    try {
      const exec = fakeExec({ stdout: 'worktree\0core.sshcommand\nssh -i key\0' });
      const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
      const res = await runner.run(['fetch', 'origin'], { cwd: repoDir, label: 'fetch' });
      expect(res).toEqual({
        code: -1,
        stdout: '',
        stderr: 'git refused: local config sets disallowed network option core.sshcommand',
        timedOut: false,
      });
      expect(exec.calls.filter((c) => c.label === 'fetch')).toEqual([]);
    } finally {
      await removeDir(repoDir);
    }
  });

  it.each([
    [['push', 'origin', 'main'], 'push'],
    [['pull', 'origin', 'main'], 'pull'],
    [['ls-remote', 'origin'], 'ls-remote'],
    [['clone', 'https://example.test/acme-app.git', 'acme-app'], 'clone'],
    [['submodule', 'update', '--init'], 'submodule'],
    [['remote', 'update'], 'remote update'],
    [['remote', 'prune', 'origin'], 'remote prune'],
    [['remote', 'show', 'origin'], 'remote show'],
    [['remote', '-v', 'show', 'origin'], 'remote show'],
    [['remote', 'set-head', 'origin', '--auto'], 'remote set-head'],
    [['remote', 'add', '-f', 'upstream', 'https://example.test/acme-app.git'], 'remote add'],
    [['fetch-pack', 'https://example.test/acme-app.git'], 'fetch-pack'],
    [['send-pack', 'https://example.test/acme-app.git'], 'send-pack'],
    [['archive', '--remote', 'origin', 'HEAD'], 'archive'],
    [['credential', 'fill'], 'credential'],
    [['difftool', 'HEAD'], 'difftool'],
    [['request-pull', 'origin/main', 'https://example.test/acme-app.git'], 'request-pull'],
    [['frobnicate'], 'frobnicate'],
    [['stash', 'drop'], 'stash drop'],
    [['stash'], 'stash'],
    [['worktree', 'prune'], 'worktree prune'],
    [['config', 'core.sshCommand', 'ssh -i key'], 'config without a read option'],
    [['clean', '-f'], 'clean without -n'],
    [['reflog', 'expire', '--all'], 'reflog expire'],
    [['reflog', 'delete', 'refs/heads/orch/upload-fix@{0}'], 'reflog delete'],
    [['update-ref', 'refs/heads/main', 'a'.repeat(40)], 'update-ref without -d and an old value'],
    [
      ['update-ref', '--no-deref', '-d', 'refs/heads/main'],
      'update-ref without -d and an old value',
    ],
    [['update-ref', '--stdin'], 'update-ref without -d and an old value'],
    [
      ['update-ref', '-d', 'refs/heads/orch/upload-fix', 'a'.repeat(40)],
      'update-ref without -d and an old value',
    ],
    [
      ['update-ref', '--no-deref', '-d', 'HEAD', 'a'.repeat(40)],
      'update-ref without -d and an old value',
    ],
    [['-C', '.', 'push'], 'push'],
    [[], 'a call without a subcommand'],
  ])('refuses the subcommand outside the allowlist %j', async (args, name) => {
    const exec = fakeExec();
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    const res = await runner.run(args, { cwd, label: 'test' });
    expect(res).toEqual({
      code: -1,
      stdout: '',
      stderr: `git refused: ${name} is not allowed`,
      timedOut: false,
    });
    expect(exec.calls).toEqual([]);
  });

  it.each([
    [['status', '--porcelain']],
    [['diff', '--numstat', 'HEAD']],
    [['log', '--oneline']],
    [['show', 'HEAD']],
    [['rev-parse', '--show-toplevel']],
    [['rev-list', '--count', 'HEAD']],
    [['symbolic-ref', '--quiet', '--short', 'HEAD']],
    [['show-ref', '--verify', '--quiet', 'refs/heads/main']],
    [['for-each-ref', '--format=%(refname)', 'refs/remotes']],
    [['check-ref-format', '--branch', 'upload-fix']],
    [['check-ignore', '-q', '.orchtopus/probe']],
    [['ls-files', '--', '.claude/settings.json']],
    [['config', '-z', '--get', 'user.name']],
    [['config', '-z', '--get-regexp', '^alias\\.']],
    [['config', '--show-origin', '--get', 'core.longpaths']],
    [['stash', 'list']],
    [['stash', 'show', '--numstat']],
    [['clean', '-n', '-d']],
    [['reflog', 'show', '--format=%H', 'refs/heads/orch/upload-fix', '--']],
    [['update-ref', '--no-deref', '-d', 'refs/heads/orch/upload-fix', 'a'.repeat(40)]],
    [['-c', 'core.quotePath=false', 'clean', '-n']],
    [['worktree', 'list', '--porcelain']],
    [['worktree', 'add', '--quiet', 'wt', 'upload-fix']],
    [['worktree', 'remove', 'wt']],
    [['worktree', 'unlock', 'wt']],
    [['remote']],
    [['remote', 'get-url', 'origin']],
    [['fetch', '--no-tags', '--no-recurse-submodules', '--', 'origin', 'main']],
    [['version']],
  ])('runs the allowed subcommand %j', async (args) => {
    const exec = fakeExec();
    const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
    expect((await runner.run(args, { cwd, label: 'allowed' })).code).toBe(0);
    expect(exec.calls.filter((c) => c.label === 'allowed')).toHaveLength(1);
  });

  it('refuses a repository whose git dir or common dir is on a network share', async () => {
    const viaGitFile = mkdtempSync(join(tmpdir(), 'orchtopus-uncgitdir-'));
    const viaCommon = mkdtempSync(join(tmpdir(), 'orchtopus-unccommon-'));
    writeFileSync(join(viaGitFile, '.git'), 'gitdir: \\\\host\\share\\acme-app\\.git\n');
    mkdirSync(join(viaCommon, '.git'));
    writeFileSync(join(viaCommon, '.git', 'commondir'), '\\\\host\\share\\acme-app\\.git\n');
    try {
      const exec = fakeExec();
      const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
      for (const dir of [viaGitFile, viaCommon]) {
        expect(await runner.run(['status'], { cwd: dir, label: 'test' })).toEqual({
          code: -1,
          stdout: '',
          stderr: 'git refused: the repository folder is on a network share',
          timedOut: false,
        });
      }
      expect(exec.calls).toEqual([]);
    } finally {
      await removeDir(viaGitFile);
      await removeDir(viaCommon);
    }
  });

  it('D2: refuses a git dir or common dir reached over a link to a share, or behind a part that cannot be read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orchtopus-linkgitdir-'));
    // Plain local folders that the walk reports as a link to a share and as unreadable.
    const share = join(root, 'code');
    const locked = join(root, 'locked');
    const viaGitFile = join(root, 'wt-gitfile');
    const viaCommon = join(root, 'wt-common');
    const viaLocked = join(root, 'wt-locked');
    mkdirSync(join(share, 'acme-app', '.git'), { recursive: true });
    mkdirSync(join(locked, 'acme-app', '.git'), { recursive: true });
    // The git dir behind the link names a plain local common dir: only the check on the git dir
    // itself, before `commondir` is read through the link, can refuse it.
    const localCommon = join(root, 'local-common');
    mkdirSync(localCommon);
    writeFileSync(join(share, 'acme-app', '.git', 'commondir'), `${localCommon}\n`);
    mkdirSync(viaGitFile);
    mkdirSync(join(viaCommon, '.git'), { recursive: true });
    mkdirSync(viaLocked);
    writeFileSync(join(viaGitFile, '.git'), `gitdir: ${join(share, 'acme-app', '.git')}\n`);
    writeFileSync(join(viaCommon, '.git', 'commondir'), `${join(share, 'acme-app', '.git')}\n`);
    writeFileSync(join(viaLocked, '.git'), `gitdir: ${join(locked, 'acme-app', '.git')}\n`);
    linkedToShare.set(share.toLowerCase(), 'network');
    linkedToShare.set(locked.toLowerCase(), 'unreadable');
    try {
      const exec = fakeExec();
      const runner = createGitRunner({ exe: 'git.exe', hooksDir: HOOKS, exec });
      for (const dir of [viaGitFile, viaCommon]) {
        expect(await runner.run(['status'], { cwd: dir, label: 'test' }), dir).toEqual({
          code: -1,
          stdout: '',
          stderr: 'git refused: the repository folder is on a network share',
          timedOut: false,
        });
      }
      expect(await runner.run(['status'], { cwd: viaLocked, label: 'test' })).toEqual({
        code: -1,
        stdout: '',
        stderr: 'git refused: the repository folder, or a folder above it, could not be read',
        timedOut: false,
      });
      expect(exec.calls).toEqual([]);
    } finally {
      linkedToShare.clear();
      await removeDir(root);
    }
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

  it('replaces a junction with a real empty directory without deleting the junction target', async () => {
    const base = mkdtempSync(join(tmpdir(), 'orchtopus-junc-'));
    const target = join(base, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    const dir = join(base, 'no-hooks');
    makeJunction(target, dir);
    await ensureEmptyDir(dir);
    expect(lstatSync(dir).isSymbolicLink()).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(join(target, 'keep.txt'))).toBe(true);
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

  /** The control run in another repository. */
  function controlIn(root: string, args: readonly string[]): void {
    git(root, ['-c', `include.path=${slash(global.file)}`, ...args]);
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

  it('config-based hooks (hook.<name>.command + event) do not run on worktree add', async () => {
    git(repo.root, ['config', 'hook.x.command', script('cfg-hook.sh', 'cfg-hook-ran', false)]);
    git(repo.root, ['config', 'hook.x.event', 'post-checkout']);
    try {
      const target = join(markers, 'wt-cfg-runner');
      const res = await runner.run(['worktree', 'add', '--quiet', '-b', 'report-export', target], {
        cwd: repo.root,
        label: 'test',
      });
      expect(res.code).toBe(0);
      expect(existsSync(join(markers, 'cfg-hook-ran'))).toBe(false);
      controlGit(['worktree', 'add', '--quiet', '-b', 'docs-site', join(markers, 'wt-cfg-ctrl')]);
      expect(existsSync(join(markers, 'cfg-hook-ran'))).toBe(true);
    } finally {
      git(repo.root, ['config', '--unset', 'hook.x.command']);
      git(repo.root, ['config', '--unset', 'hook.x.event']);
    }
  });

  it('refuses fail-closed when a local filter driver or hook name contains =', async () => {
    const r = await createTempRepo();
    try {
      git(r.root, ['config', 'filter.x=y.clean', script('eq-clean.sh', 'eq-clean-ran')]);
      git(r.root, ['config', 'filter.x=y.required', 'true']);
      writeFileSync(join(r.root, '.git', 'info', 'attributes'), '* filter=x=y\n');
      touch(join(r.root, 'README.md'));
      // Control run writes the marker.
      git(r.root, ['-c', `include.path=${slash(global.file)}`, 'status', '--porcelain']);
      expect(existsSync(join(markers, 'eq-clean-ran'))).toBe(true);
      unlinkSync(join(markers, 'eq-clean-ran'));

      const res = await runner.run(['status', '--porcelain'], { cwd: r.root, label: 'test' });
      expect(res.code).toBe(-1);
      expect(res.timedOut).toBe(false);
      expect(res.stderr).toContain('filter.x=y');
      expect(existsSync(join(markers, 'eq-clean-ran'))).toBe(false);

      git(r.root, ['config', '--remove-section', 'filter.x=y']);
      git(r.root, ['config', 'hook.a=b.command', 'echo bad']);
      const hookRes = await runner.run(['status', '--porcelain'], { cwd: r.root, label: 'test' });
      expect(hookRes.code).toBe(-1);
      expect(hookRes.stderr).toContain('hook.a=b');
    } finally {
      await r.cleanup();
    }
  });

  it('submodule filter drivers do not run through superproject status or diff', async () => {
    const sub = await createTempRepo();
    const sup = await createTempRepo();
    try {
      writeFileSync(join(sub.root, 'sub.txt'), 'hello\n');
      writeFileSync(join(sub.root, '.gitattributes'), '*.txt filter=subdrv\n');
      git(sub.root, ['add', 'sub.txt', '.gitattributes']);
      git(sub.root, ['commit', '--quiet', '-m', 'sub files']);

      git(sup.root, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '--quiet',
        sub.root,
        'sm',
      ]);
      git(sup.root, ['commit', '--quiet', '-m', 'add submodule']);
      git(join(sup.root, 'sm'), [
        'config',
        'filter.subdrv.clean',
        script('sub-clean.sh', 'sub-clean-ran'),
      ]);
      git(join(sup.root, 'sm'), ['config', 'filter.subdrv.required', 'true']);
      git(sup.root, ['config', 'submodule.sm.ignore', 'none']);
      touch(join(sup.root, 'sm', 'sub.txt'));

      const st = await runner.run(['status', '--porcelain'], { cwd: sup.root, label: 'test' });
      expect(st.code).toBe(0);
      const df = await runner.run(['diff', '--numstat', 'HEAD', '--'], {
        cwd: sup.root,
        label: 'test',
      });
      expect(df.code).toBe(0);
      expect(existsSync(join(markers, 'sub-clean-ran'))).toBe(false);

      git(sup.root, ['-c', `include.path=${slash(global.file)}`, 'status', '--porcelain']);
      expect(existsSync(join(markers, 'sub-clean-ran'))).toBe(true);
    } finally {
      await sup.cleanup();
      await sub.cleanup();
    }
  });

  it('partial clone does not lazy-fetch through uploadpack on diff', async () => {
    const up = await createTempRepo();
    const cloneBase = mkdtempSync(join(tmpdir(), 'orchtopus-partial-'));
    try {
      git(up.root, ['config', 'uploadpack.allowfilter', 'true']);
      git(up.root, ['config', 'uploadpack.allowanysha1inwant', 'true']);
      writeFileSync(join(up.root, 'data.txt'), 'one\n');
      git(up.root, ['add', 'data.txt']);
      git(up.root, ['commit', '--quiet', '-m', 'one']);
      writeFileSync(join(up.root, 'data.txt'), 'two\n');
      git(up.root, ['add', 'data.txt']);
      git(up.root, ['commit', '--quiet', '-m', 'two']);

      const partialDir = join(cloneBase, 'partial');
      git(cloneBase, [
        'clone',
        '--quiet',
        '--no-checkout',
        '--filter=blob:none',
        `file:///${slash(up.root)}`,
        partialDir,
      ]);
      git(partialDir, [
        'config',
        'remote.origin.uploadpack',
        script('uploadpack.sh', 'lazy-fetch-ran', false),
      ]);

      await runner.run(['diff', '--numstat', 'HEAD~1', 'HEAD', '--'], {
        cwd: partialDir,
        label: 'test',
      });
      expect(existsSync(join(markers, 'lazy-fetch-ran'))).toBe(false);

      try {
        git(partialDir, [
          '-c',
          `include.path=${slash(global.file)}`,
          'diff',
          '--numstat',
          'HEAD~1',
          'HEAD',
          '--',
        ]);
      } catch {
        // Dummy uploadpack writes no pack; the marker proves git launched it.
      }
      expect(existsSync(join(markers, 'lazy-fetch-ran'))).toBe(true);
    } finally {
      await up.cleanup();
      await removeDir(cloneBase);
    }
  });

  it.each([
    ['core.sshCommand', 'ssh -i key', 'core.sshcommand'],
    [
      'url.https://example.test/.insteadOf',
      'https://other.test/',
      'url.https://example.test/.insteadof',
    ],
    ['core.alternateRefsCommand', 'alt-cmd', 'core.alternaterefscommand'],
    ['http.proxy', 'http://proxy.test', 'http.proxy'],
    [
      'http.https://example.test/.extraHeader',
      'Authorization: x',
      'http.https://example.test/.extraheader',
    ],
    ['remote.origin.proxy', 'http://proxy.test', 'remote.origin.proxy'],
    ['protocol.file.allow', 'always', 'protocol.file.allow'],
  ])('the real probe refuses fetch when repo-local config sets %s', async (key, value, shown) => {
    const net = await createTempRepo({ withRemote: true });
    try {
      git(net.root, ['config', key, value]);
      const res = await runner.run(['fetch', 'origin'], { cwd: net.root, label: 'test' });
      expect(res).toEqual({
        code: -1,
        stdout: '',
        stderr: `git refused: local config sets disallowed network option ${shown}`,
        timedOut: false,
      });
    } finally {
      await net.cleanup();
    }
  });

  it.each([
    ['http://127.0.0.1:9/acme-app.git', 'http'],
    ['ext::sh -c echo% ext-ran', 'ext'],
    ['foo::https://example.test/acme-app.git', 'foo'],
  ])('the fetch refuses the remote %s', async (url, transport) => {
    const net = await createTempRepo();
    try {
      git(net.root, ['remote', 'add', 'origin', url]);
      const res = await runner.run(['fetch', 'origin'], { cwd: net.root, label: 'test' });
      expect(res.code).toBe(128);
      expect(res.stderr.trim()).toBe(`fatal: transport '${transport}' not allowed`);
    } finally {
      await net.cleanup();
    }
  });

  it('a clean repository fetches through the runner', async () => {
    const net = await createTempRepo({ withRemote: true });
    try {
      const res = await runner.run(['fetch', '--no-tags', 'origin', 'main'], {
        cwd: net.root,
        label: 'test',
      });
      expect(res.code).toBe(0);
    } finally {
      await net.cleanup();
    }
  });

  it('a repository core.alternateRefsCommand does not run on fetch', async () => {
    const net = await createTempRepo({ withRemote: true });
    const other = await createTempRepo();
    try {
      writeFileSync(
        join(net.root, '.git', 'objects', 'info', 'alternates'),
        `${slash(join(other.root, '.git', 'objects'))}\n`,
      );
      git(net.root, [
        'config',
        'core.alternateRefsCommand',
        script('alt-refs.sh', 'alt-refs-ran', false),
      ]);
      const res = await runner.run(['fetch', 'origin'], { cwd: net.root, label: 'test' });
      expect(res.stderr).toBe(
        'git refused: local config sets disallowed network option core.alternaterefscommand',
      );
      expect(existsSync(join(markers, 'alt-refs-ran'))).toBe(false);
    } finally {
      await other.cleanup();
      await net.cleanup();
    }
  });

  it('fetch does not recurse into a submodule whose own config sets uploadpack', async () => {
    const sub = await createTempRepo();
    const sup = await createTempRepo({ withRemote: true });
    try {
      git(sup.root, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '--quiet',
        sub.root,
        'sm',
      ]);
      git(sup.root, ['commit', '--quiet', '-m', 'add submodule']);
      git(sup.root, ['config', 'fetch.recurseSubmodules', 'true']);
      git(join(sup.root, 'sm'), [
        'config',
        'remote.origin.uploadpack',
        script('sub-uploadpack.sh', 'sub-uploadpack-ran', false),
      ]);

      const res = await runner.run(['fetch', 'origin'], { cwd: sup.root, label: 'test' });
      expect(res.code).toBe(0);
      expect(existsSync(join(markers, 'sub-uploadpack-ran'))).toBe(false);

      // Control: the same fetch without the runner recurses and runs the submodule's uploadpack.
      try {
        controlIn(sup.root, ['-c', 'protocol.file.allow=always', 'fetch', 'origin']);
      } catch {
        // The dummy uploadpack sends no refs; the marker is what counts.
      }
      expect(existsSync(join(markers, 'sub-uploadpack-ran'))).toBe(true);
    } finally {
      await sup.cleanup();
      await sub.cleanup();
    }
  });

  it('gpg.program does not run through log.showSignature=true on stash list or log', async () => {
    const r = await createTempRepo();
    try {
      const raw = git(r.root, ['cat-file', 'commit', 'HEAD']);
      const splitAt = raw.indexOf('\n\n');
      const signedText =
        `${raw.slice(0, splitAt)}\n` +
        'gpgsig -----BEGIN PGP SIGNATURE-----\n' +
        ' dummy\n' +
        ' -----END PGP SIGNATURE-----\n' +
        `${raw.slice(splitAt + 1)}\n`;
      const commitFile = join(markers, 'signed-commit.txt');
      writeFileSync(commitFile, signedText);
      const sha = git(r.root, ['hash-object', '-t', 'commit', '-w', commitFile]);
      git(r.root, ['update-ref', 'refs/heads/signed', sha]);
      git(r.root, ['update-ref', '--create-reflog', '-m', 'signed stash', 'refs/stash', sha]);
      git(r.root, ['config', 'log.showSignature', 'true']);
      git(r.root, ['config', 'gpg.program', script('gpg.sh', 'gpg-ran', false)]);

      const st = await runner.run(['stash', 'list'], { cwd: r.root, label: 'test' });
      expect(st.code).toBe(0);
      const lg = await runner.run(['log', '-1', 'signed'], { cwd: r.root, label: 'test' });
      expect(lg.code).toBe(0);
      expect(existsSync(join(markers, 'gpg-ran'))).toBe(false);

      git(r.root, ['-c', `include.path=${slash(global.file)}`, 'stash', 'list']);
      expect(existsSync(join(markers, 'gpg-ran'))).toBe(true);
    } finally {
      await r.cleanup();
    }
  });

  it('re-probes when include.path file changes or includeIf onbranch switches', async () => {
    const r = await createTempRepo();
    try {
      const incFile = join(markers, 'inc.gitconfig');
      writeFileSync(incFile, '[core]\n');
      git(r.root, ['config', 'include.path', slash(incFile)]);
      writeFileSync(join(r.root, '.gitattributes'), '*.txt filter=incdrv\n*.md filter=brdrv\n');
      writeFileSync(join(r.root, 'a.txt'), 'hello\n');
      git(r.root, ['add', '.gitattributes', 'a.txt']);
      git(r.root, ['commit', '--quiet', '-m', 'inc test']);

      // First run caches/probes while inc.gitconfig has no filter driver.
      await runner.run(['status', '--porcelain'], { cwd: r.root, label: 'test' });
      // Modify included file without touching .git/config mtime; runner must re-probe and block it.
      writeFileSync(
        incFile,
        `[filter "incdrv"]\n\tclean = ${script('inc-clean.sh', 'inc-clean-ran')}\n\trequired = true\n`,
      );
      touch(join(r.root, 'a.txt'));
      const incRes = await runner.run(['status', '--porcelain'], { cwd: r.root, label: 'test' });
      expect(incRes.code).toBe(0);
      expect(existsSync(join(markers, 'inc-clean-ran'))).toBe(false);

      // includeIf onbranch: switch to changelog after probing on main.
      const brFile = join(markers, 'branch.gitconfig');
      writeFileSync(
        brFile,
        `[filter "brdrv"]\n\tclean = ${script('br-clean.sh', 'br-clean-ran')}\n\trequired = true\n`,
      );
      git(r.root, ['config', 'includeIf.onbranch:changelog.path', slash(brFile)]);
      await runner.run(['status', '--porcelain'], { cwd: r.root, label: 'test' });
      git(r.root, ['switch', '--quiet', '-c', 'changelog']);
      touch(join(r.root, 'README.md'));
      const brRes = await runner.run(['status', '--porcelain'], { cwd: r.root, label: 'test' });
      expect(brRes.code).toBe(0);
      expect(existsSync(join(markers, 'br-clean-ran'))).toBe(false);
    } finally {
      await r.cleanup();
    }
  });
});
