import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnFile } from '../process/spawn';
import { git } from '../test-helpers/temp-repo';
import {
  describeExit,
  FolderMissingError,
  gitFailure,
  GitMissingError,
  isAuthFailure,
  runGit,
} from './git';
import { gitPosture } from './runner';

// Real git by default; a test replaces one outcome to drive the mapping of runGit.
vi.mock('../process/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../process/spawn')>();
  return { ...actual, spawnFile: vi.fn(actual.spawnFile) };
});

const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orchtopus-git-'));
  dirs.push(dir);
  return dir;
}

describe.runIf(process.platform === 'win32')('runGit on Windows', () => {
  // libuv searches the child's cwd before PATH unless this variable is set in the parent.
  it('runs the git from PATH, not a git.exe planted in the working folder', async () => {
    vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined);
    const repo = tempDir();
    const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
    copyFileSync(join(systemRoot, 'System32', 'hostname.exe'), join(repo, 'git.exe'));
    const result = await runGit(['version'], { cwd: repo });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^git version /);
  });
});

describe('git posture', () => {
  it('runGit passes core.longpaths', async () => {
    const res = await runGit(['config', '--show-origin', '--get', 'core.longpaths'], {
      cwd: tempDir(),
    });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe('command line:\ttrue');
  });

  it('runGit passes an empty core.askPass', async () => {
    const res = await runGit(['config', '--show-origin', '-z', '--get', 'core.askPass'], {
      cwd: tempDir(),
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('command line:\u0000\u0000');
  });

  it('runGit starts git with the posture env', async () => {
    vi.stubEnv('GIT_ASKPASS', 'C:/helper.exe');
    vi.stubEnv('SSH_ASKPASS', 'C:/helper.exe');
    vi.stubEnv('LC_ALL', 'de_CH.UTF-8');
    // The runner refuses aliases, so the request runGit builds is replayed with an env alias.
    const spawn = vi.mocked(spawnFile);
    spawn.mockClear();
    expect((await runGit(['version'], { cwd: tempDir() })).code).toBe(0);
    const request = spawn.mock.lastCall?.[1];
    if (request === undefined) throw new Error('expected a git request');
    const prefix = request.args.slice(0, request.args.indexOf('version'));
    const outcome = await spawnFile('git', {
      ...request,
      args: [...prefix, '-c', 'alias.showenv=!env', 'showenv'],
    });
    if (outcome.kind !== 'exit') throw new Error(`git did not run: ${outcome.kind}`);
    const res = outcome;
    expect(res.code).toBe(0);
    const seen = new Map<string, string>();
    for (const line of res.stdout.split(/\r?\n/)) {
      const at = line.indexOf('=');
      if (at > 0) seen.set(line.slice(0, at).toUpperCase(), line.slice(at + 1));
    }
    expect(seen.get('LC_ALL')).toBe('C');
    expect(seen.get('GIT_OPTIONAL_LOCKS')).toBe('0');
    expect(seen.get('GCM_INTERACTIVE')).toBe('never');
    expect(seen.get('GIT_TERMINAL_PROMPT')).toBe('0');
    expect(seen.get('SSH_ASKPASS_REQUIRE')).toBe('never');
    expect(seen.has('GIT_ASKPASS')).toBe(false);
    expect(seen.has('SSH_ASKPASS')).toBe(false);
  });

  it('a failure without stderr names the exit code', async () => {
    const repo = tempDir();
    git(repo, ['init', '--quiet']);
    const res = await runGit(['rev-parse', '--verify', '--quiet', 'nope'], { cwd: repo });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('');
    expect(gitFailure('rev-parse', res)).toBe('rev-parse failed: git exited with code 1');
  });

  it('a failure with stderr keeps the git output', () => {
    const res = { code: 128, stdout: '', stderr: 'fatal: not a git repository\n' };
    expect(gitFailure('git worktree add', res)).toBe(
      'git worktree add failed: fatal: not a git repository',
    );
  });

  it('describeExit shows Windows status codes in hex', () => {
    expect(describeExit(3221225794)).toBe('0xC0000142');
    expect(describeExit(0xc0000005)).toBe('0xC0000005');
    expect(describeExit(128)).toBe('128');
    expect(describeExit(-1)).toBe('-1');
  });

  it('describeExit switches to hex exactly at 0xC0000000', () => {
    expect(describeExit(0xbfffffff)).toBe('3221225471');
    expect(describeExit(0xc0000000)).toBe('0xC0000000');
  });

  it('isAuthFailure recognises git and GCM login failures', () => {
    expect(
      isAuthFailure(
        "fatal: could not read Username for 'https://example.test': terminal prompts disabled\n",
      ),
    ).toBe(true);
    expect(isAuthFailure("fatal: Authentication failed for 'https://example.test/x.git/'")).toBe(
      true,
    );
    expect(
      isAuthFailure('fatal: Cannot prompt because user interactivity has been disabled.'),
    ).toBe(true);
    expect(isAuthFailure("fatal: could not read Password for 'https://u@example.test'")).toBe(true);
    expect(isAuthFailure("fatal: 'origin' does not appear to be a git repository")).toBe(false);
    expect(isAuthFailure('')).toBe(false);
  });

  it('tests use the isolated config', async () => {
    const file = process.env['GIT_CONFIG_GLOBAL'];
    expect(file).toBeDefined();
    expect(process.env['GIT_CONFIG_NOSYSTEM']).toBe('1');
    const cwd = tempDir();
    const name = await runGit(['config', '--global', '--get', 'user.name'], { cwd });
    expect(name.stdout.trim()).toBe('Demo');
    const origin = await runGit(
      ['config', '--global', '--show-origin', '-z', '--get', 'user.name'],
      { cwd },
    );
    const shown = (origin.stdout.split('\u0000')[0] ?? '').replace(/^file:/, '');
    const norm = (p: string): string => resolve(p).toLowerCase();
    expect(norm(shown)).toBe(norm(file ?? ''));
  });
});

describe('the hooks folder of runGit', () => {
  it('is a path under the app executable that cannot be created, and no temp folder is made', () => {
    const hooksDir = join(process.execPath, 'nohooks');
    expect(existsSync(hooksDir)).toBe(false);
    expect(() => mkdirSync(hooksDir, { recursive: true })).toThrow(/ENOTDIR|EEXIST|ENOENT/);
    const source = readFileSync(join(import.meta.dirname, 'git.ts'), 'utf8');
    expect(source).not.toMatch(/mkdtemp|tmpdir/);
  });

  it('a planted hook in the repository does not run on worktree add', async () => {
    const root = tempDir();
    const markers = tempDir();
    const marker = join(markers, 'hook-ran').replaceAll('\\', '/');
    git(root, ['init', '--quiet', '-b', 'main']);
    git(root, ['commit', '--quiet', '--allow-empty', '-m', 'init']);
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(
      join(root, '.git', 'hooks', 'post-checkout'),
      `#!/bin/sh\necho ran > "${marker}"\n`,
    );
    const res = await runGit(
      ['worktree', 'add', '--quiet', '-b', 'upload-fix', join(markers, 'wt')],
      {
        cwd: root,
      },
    );
    expect(res.code).toBe(0);
    expect(existsSync(join(markers, 'hook-ran'))).toBe(false);
  });
});

describe('runGit maps spawn outcomes', () => {
  const spawn = vi.mocked(spawnFile);

  it('asks the registry for git with the posture config, the folder and the timeout', async () => {
    spawn.mockResolvedValueOnce({ kind: 'exit', code: 0, stdout: 'ok', stderr: '' });
    const cwd = tempDir();
    const res = await runGit(['status'], { cwd, timeoutMs: 1234 });
    expect(res).toEqual({ code: 0, stdout: 'ok', stderr: '' });
    const [id, request] = spawn.mock.lastCall ?? [];
    expect(id).toBe('git');
    // The hooks folder is a child of a file, so it can never exist and nothing can be put there.
    const hooksDir = join(process.execPath, 'nohooks');
    expect(request).toMatchObject({
      args: [...gitPosture({ hooksDir }).prefix, 'status', '--ignore-submodules=all'],
      cwd,
      timeoutMs: 1234,
      extraEnv: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
  });

  it('a non-zero exit is a result', async () => {
    spawn.mockResolvedValueOnce({ kind: 'exit', code: 128, stdout: '', stderr: 'fatal: x' });
    expect(await runGit(['status'], { cwd: tempDir() })).toEqual({
      code: 128,
      stdout: '',
      stderr: 'fatal: x',
    });
  });

  it('a timeout gives code -1 and the "timed out after N s" text', async () => {
    spawn.mockResolvedValueOnce({ kind: 'timeout', stdout: '', stderr: '' });
    expect(await runGit(['status'], { cwd: tempDir(), timeoutMs: 20 })).toEqual({
      code: -1,
      stdout: '',
      stderr: 'git timed out after 0.0 s',
    });
    spawn.mockResolvedValueOnce({ kind: 'timeout', stdout: 'part', stderr: 'warn' });
    expect(await runGit(['status'], { cwd: tempDir(), timeoutMs: 90_000 })).toEqual({
      code: -1,
      stdout: 'part',
      stderr: 'warn\ngit timed out after 90.0 s',
    });
  });

  it('not-found is a missing git, or a missing folder when the folder is gone', async () => {
    spawn.mockResolvedValueOnce({ kind: 'not-found' });
    await expect(runGit(['status'], { cwd: tempDir() })).rejects.toBeInstanceOf(GitMissingError);
    spawn.mockResolvedValueOnce({ kind: 'not-found' });
    await expect(
      runGit(['status'], { cwd: join(tempDir(), 'gone-acme-app') }),
    ).rejects.toBeInstanceOf(FolderMissingError);
  });

  it('a failed start rejects with its error', async () => {
    const error = new Error('spawn UNKNOWN');
    spawn.mockResolvedValueOnce({ kind: 'failed', error, stdout: '', stderr: '' });
    await expect(runGit(['status'], { cwd: tempDir() })).rejects.toBe(error);
  });
});
