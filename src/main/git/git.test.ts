import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeExit,
  gitEnv,
  gitFailure,
  isAuthFailure,
  runGit,
  taskkillCommand,
  type GitSpawn,
} from './git';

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
    const result = await runGit(['--version'], { cwd: repo });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^git version /);
  });
});

describe('git posture', () => {
  it('gitEnv sets the posture', () => {
    const env = gitEnv({
      PATH: 'C:/bin',
      GIT_ASKPASS: 'C:/helper.exe',
      SSH_ASKPASS: 'C:/helper.exe',
      git_askpass: 'C:/other.exe',
      GIT_DIR: 'C:/elsewhere/.git',
      lc_all: 'de_CH.UTF-8',
    });
    expect(env).toMatchObject({
      PATH: 'C:/bin',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GCM_INTERACTIVE: 'never',
      LC_ALL: 'C',
      SSH_ASKPASS_REQUIRE: 'never',
    });
    const keys = Object.keys(env).map((key) => key.toUpperCase());
    expect(keys).not.toContain('GIT_ASKPASS');
    expect(keys).not.toContain('SSH_ASKPASS');
    expect(keys).not.toContain('GIT_DIR');
    expect(keys.filter((key) => key === 'LC_ALL')).toHaveLength(1);
  });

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
    const res = await runGit(['-c', 'alias.showenv=!env', 'showenv'], { cwd: tempDir() });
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
    expect((await runGit(['init', '--quiet'], { cwd: repo })).code).toBe(0);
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

describe('runGit timeout', () => {
  interface FakeCall {
    options: Record<string, unknown>;
    done: Parameters<GitSpawn>[3];
  }

  /** A git that never exits by itself; the test ends it through the kill. */
  function fakeGit() {
    const calls: FakeCall[] = [];
    const kill = vi.fn(() => true);
    const spawn: GitSpawn = (_file, _args, options, done) => {
      calls.push({ options: options as unknown as Record<string, unknown>, done });
      return { pid: 4242, exitCode: null, signalCode: null, kill };
    };
    return { calls, kill, spawn };
  }

  /** A git whose kill records itself and ends the process, as `child.kill()` would. */
  function killableGit(order: string[], child: { exitCode: number | null } = { exitCode: null }) {
    let done: Parameters<GitSpawn>[3] | undefined;
    const kill = vi.fn(() => {
      order.push('kill');
      done?.(Object.assign(new Error('Command failed'), { code: 1 }), '', '');
      return true;
    });
    const spawn: GitSpawn = (_file, _args, _options, callback) => {
      done = callback;
      return { pid: 4242, exitCode: child.exitCode, signalCode: null, kill };
    };
    return { kill, spawn };
  }

  it(
    'on Windows kills the process tree while git is still running, then the child',
    { timeout: 2_000 },
    async () => {
      const order: string[] = [];
      const git = killableGit(order);
      const killTree = vi.fn((pid: number) => {
        order.push(`taskkill ${String(pid)}`);
        return Promise.resolve();
      });
      const res = await runGit(
        ['worktree', 'add'],
        { cwd: tempDir(), timeoutMs: 20 },
        { spawn: git.spawn, killTree, platform: 'win32' },
      );
      expect(order).toEqual(['taskkill 4242', 'kill']);
      expect(res).toEqual({ code: -1, stdout: '', stderr: 'git timed out after 0 s' });
    },
  );

  it('does not use the timeout of execFile, which ends only the parent', async () => {
    const order: string[] = [];
    const git = killableGit(order);
    const calls: Record<string, unknown>[] = [];
    const spawn: GitSpawn = (file, args, options, done) => {
      calls.push(options as unknown as Record<string, unknown>);
      return git.spawn(file, args, options, done);
    };
    await runGit(
      ['status'],
      { cwd: tempDir(), timeoutMs: 20 },
      { spawn, killTree: () => Promise.resolve(), platform: 'win32' },
    );
    expect(calls[0]?.['timeout']).toBeUndefined();
  });

  it('skips taskkill when git already exited (its pid may be reused)', async () => {
    const order: string[] = [];
    const git = killableGit(order, { exitCode: 0 });
    const killTree = vi.fn(() => Promise.resolve());
    const res = await runGit(
      ['status'],
      { cwd: tempDir(), timeoutMs: 20 },
      { spawn: git.spawn, killTree, platform: 'win32' },
    );
    expect(killTree).not.toHaveBeenCalled();
    expect(order).toEqual(['kill']);
    expect(res.code).toBe(-1);
  });

  it('a failing taskkill still kills the child and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const order: string[] = [];
      const git = killableGit(order);
      const res = await runGit(
        ['status'],
        { cwd: tempDir(), timeoutMs: 20 },
        {
          spawn: git.spawn,
          killTree: () => Promise.reject(new Error('taskkill failed')),
          platform: 'win32',
        },
      );
      await new Promise((done) => setTimeout(done, 20));
      expect(order).toEqual(['kill']);
      expect(res.code).toBe(-1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a git that calls back at once does not trip over the timer', async () => {
    const spawn: GitSpawn = (_file, _args, _options, done) => {
      done(null, 'ok\n', '');
      return { pid: 4242, exitCode: 0, signalCode: null, kill: () => true };
    };
    const res = await runGit(['status'], { cwd: tempDir(), timeoutMs: 20 }, { spawn });
    expect(res).toEqual({ code: 0, stdout: 'ok\n', stderr: '' });
  });

  it('elsewhere kills the child', async () => {
    const git = fakeGit();
    git.kill.mockImplementation(() => {
      const killed = Object.assign(new Error('killed'), {
        killed: true,
        signal: 'SIGTERM' as const,
      });
      git.calls[0]?.done(killed, '', '');
      return true;
    });
    const killTree = vi.fn(() => Promise.resolve());
    const res = await runGit(
      ['status'],
      { cwd: tempDir(), timeoutMs: 20 },
      { spawn: git.spawn, killTree, platform: 'linux' },
    );
    expect(res.code).toBe(-1);
    expect(killTree).not.toHaveBeenCalled();
  });

  it('a git that exits in time is never killed', async () => {
    const killTree = vi.fn(() => Promise.resolve());
    const kill = vi.fn(() => true);
    const spawn: GitSpawn = (_file, _args, _options, done) => {
      setImmediate(() => {
        done(null, 'ok\n', '');
      });
      return { pid: 4242, kill };
    };
    const res = await runGit(
      ['status'],
      { cwd: tempDir(), timeoutMs: 50 },
      { spawn, killTree, platform: 'win32' },
    );
    expect(res).toEqual({ code: 0, stdout: 'ok\n', stderr: '' });
    await new Promise((done) => setTimeout(done, 80));
    expect(killTree).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('runs taskkill from System32 of the checked system root', () => {
    expect(taskkillCommand(4242, { SystemRoot: 'D:\\Win' })).toEqual({
      file: 'D:\\Win\\System32\\taskkill.exe',
      args: ['/T', '/F', '/PID', '4242'],
    });
    expect(() => taskkillCommand(4242, { SystemRoot: '\\\\server\\share' })).toThrow();
  });
});
