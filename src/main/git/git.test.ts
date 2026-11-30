import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeExit, gitEnv, gitFailure, runGit } from './git';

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
  });

  it('runGit passes core.longpaths', async () => {
    const res = await runGit(['config', '--show-origin', '--get', 'core.longpaths'], {
      cwd: tempDir(),
    });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe('command line:\ttrue');
  });

  it('a failure without stderr names the exit code', async () => {
    const repo = tempDir();
    expect((await runGit(['init', '--quiet'], { cwd: repo })).code).toBe(0);
    const res = await runGit(['rev-parse', '--verify', '--quiet', 'nope'], { cwd: repo });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('');
    expect(gitFailure('rev-parse', res)).toContain('git exited with code 1');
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
