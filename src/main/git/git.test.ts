import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runGit } from './git';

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
