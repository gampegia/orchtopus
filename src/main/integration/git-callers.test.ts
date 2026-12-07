import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeConfigPaths } from '../claude/claude-home';
import { pathOf } from '../exe-on-path';
import { findGitOnPath, gitOut, runGit } from '../git/git';
import { inspectRepo } from '../git/repo-info';
import { gitPosture } from '../git/runner';
import {
  checkNewWorktree,
  createWorktree,
  ensureWorktreesExcluded,
  listWorktrees,
  removeWorktree,
  resolveBase,
  worktreeIsClean,
} from '../git/worktrees';
import { ENFORCE_GIT_POSTURE, GIT_REQUIRED_ARGS, spawnFile } from '../process/spawn';
import { suggestCopyList } from '../projects/detect';
import { runSetupCheck } from '../projects/setup-check';
import { createTempRepo, git, removeDir, type TempRepo } from '../test-helpers/temp-repo';

vi.mock('../process/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../process/spawn')>();
  return { ...actual, spawnFile: vi.fn(actual.spawnFile) };
});

const root = join(import.meta.dirname, '..', '..', '..');
const CHILD_PROCESS_IMPORT = /(?:from|import\(|require\()\s*['"](?:node:)?child_process['"]/;

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectSourceFiles(full));
    else if (/\.tsx?$/.test(name)) {
      out.push(relative(root, full).replaceAll('\\', '/'));
    }
  }
  return out;
}

function isAllowedChildProcessFile(relPath: string): boolean {
  if (relPath === 'src/main/process/spawn.ts') return true;
  if (/\.test\.tsx?$/.test(relPath)) return true;
  if (relPath.includes('/test-helpers/')) return true;
  return false;
}

function findChildProcessViolations(
  files: readonly string[],
  read: (file: string) => string,
): string[] {
  return files.filter(
    (file) => !isAllowedChildProcessFile(file) && CHILD_PROCESS_IMPORT.test(read(file)),
  );
}

function assertMatchesRequiredArgs(
  args: readonly string[],
  options: { allowLazyFetch?: boolean } = {},
): void {
  for (const required of GIT_REQUIRED_ARGS) {
    if (options.allowLazyFetch === true && required === '--no-lazy-fetch') {
      expect(args).not.toContain('--no-lazy-fetch');
      continue;
    }
    if (required.startsWith('--')) {
      expect(args, required).toContain(required);
    } else {
      const matched = args.some(
        (arg, i) =>
          args[i - 1] === '-c' &&
          (required === 'core.hooksPath='
            ? arg.startsWith(required) && arg.length > required.length
            : arg === required),
      );
      expect(matched, `expected -c ${required} in git args`).toBe(true);
    }
  }
}

describe('Task 20b: every child process through the registry', () => {
  const spawn = vi.mocked(spawnFile);

  beforeEach(() => {
    spawn.mockClear();
  });

  it('ENFORCE_GIT_POSTURE is true and GIT_REQUIRED_ARGS matches the hardened Task 9 posture', () => {
    expect(ENFORCE_GIT_POSTURE).toBe(true);

    const posture = gitPosture({ hooksDir: 'C:\\state\\no-hooks' });
    const hookFlags = posture.prefix.filter((a) => /^hook\..+\.enabled=false$/.test(a));
    expect(hookFlags).toHaveLength(28);

    const expectedRequired = [
      'core.longpaths=true',
      'core.askPass=',
      'core.hooksPath=',
      'core.fsmonitor=false',
      'core.untrackedCache=false',
      'protocol.ext.allow=never',
      'log.showSignature=false',
      ...hookFlags,
      '--no-lazy-fetch',
      '--no-optional-locks',
    ];
    expect(GIT_REQUIRED_ARGS).toEqual(expectedRequired);
    assertMatchesRequiredArgs(posture.prefix);
  });

  describe('real M1 git callers', () => {
    let repo: TempRepo;
    let claudeDir: string;

    beforeAll(async () => {
      repo = await createTempRepo();
      mkdirSync(join(repo.root, '.claude'), { recursive: true });
      writeFileSync(
        join(repo.root, '.claude', 'settings.json'),
        JSON.stringify({ permissions: {} }),
      );
      git(repo.root, ['add', '.claude/settings.json']);
      git(repo.root, ['commit', '--quiet', '-m', 'add claude settings']);

      claudeDir = mkdtempSync(join(tmpdir(), 'orchtopus-claude-home-'));
      const claudePaths = claudeConfigPaths({ CLAUDE_CONFIG_DIR: claudeDir }, claudeDir);
      writeFileSync(
        claudePaths.globalConfig,
        JSON.stringify({
          projects: { [repo.root.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true } },
        }),
      );
    });

    afterAll(async () => {
      await repo.cleanup();
      rmSync(claudeDir, { recursive: true, force: true });
    });

    it('every own git call carries the runner flags', async () => {
      const claudePaths = claudeConfigPaths({ CLAUDE_CONFIG_DIR: claudeDir }, claudeDir);

      expect((await runGit(['status'], { cwd: repo.root })).code).toBe(0);
      expect(await gitOut(['rev-parse', 'HEAD'], repo.root)).toMatch(/^[0-9a-f]{40}$/);

      const inspected = await inspectRepo(repo.root);
      expect(inspected.ok).toBe(true);

      const copyList = await suggestCopyList(repo.root);
      expect(copyList).toEqual(['.env']);

      const setupItems = await runSetupCheck({
        root: repo.root,
        checkCommands: { test: 'npm test', lint: null, typecheck: null },
        cli: { found: true, version: '2.1.332', supported: true },
        claudePaths,
        env: {},
        dataFolderProblem: null,
      });
      expect(setupItems.some((item) => item.id === 'committed-personal-settings')).toBe(true);

      expect(await checkNewWorktree(repo.root, 'upload-fix', 'orch/upload-fix')).toBeNull();
      expect(await ensureWorktreesExcluded(repo.root)).toBe('added');
      expect(await listWorktrees(repo.root)).toHaveLength(1);

      const wt = await createWorktree({
        root: repo.root,
        task: 'upload-fix',
        branch: 'orch/upload-fix',
        base: 'HEAD',
      });
      expect(await worktreeIsClean(wt.path)).toBe(true);
      expect(await removeWorktree(repo.root, wt.path)).toBe('removed');

      expect(spawn.mock.calls.length).toBeGreaterThan(0);
      for (const [id, req] of spawn.mock.calls) {
        expect(id).toBe('git');
        assertMatchesRequiredArgs(req.args);
        expect(req.extraEnv).toEqual({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
      }
    });
  });

  // resolveBase is the one network call among the moved callers: probe, then lazy fetch allowed.
  describe('resolveBase (fetch) network posture', () => {
    let repo: TempRepo;

    beforeAll(async () => {
      repo = await createTempRepo({ withRemote: true });
    });

    afterAll(async () => {
      await repo.cleanup();
    });

    it('probes network config and opts out of --no-lazy-fetch while keeping all other flags', async () => {
      const res = await resolveBase(repo.root, 'origin', 'main', false);
      expect(res).toEqual({ base: 'origin/main', fetchFailed: false });

      const fetchCall = spawn.mock.calls.find(([, req]) => req.args.includes('fetch'));
      expect(fetchCall).toBeDefined();
      if (fetchCall === undefined) throw new Error('expected fetch call');
      const [id, req] = fetchCall;
      expect(id).toBe('git');
      expect((req as { allowLazyFetch?: boolean }).allowLazyFetch).toBe(true);
      assertMatchesRequiredArgs(req.args, { allowLazyFetch: true });
      expect(req.args.slice(req.args.indexOf('fetch'))).toEqual([
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        '--',
        'origin',
        'main',
      ]);
      expect(req.extraEnv).toEqual({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });

      const probeCalls = spawn.mock.calls.filter(([, r]) => r.args.includes('--get-regexp'));
      expect(probeCalls.length).toBeGreaterThan(0);
      for (const [probeId, probeReq] of probeCalls) {
        expect(probeId).toBe('git');
        expect((probeReq as { allowLazyFetch?: boolean }).allowLazyFetch).not.toBe(true);
        assertMatchesRequiredArgs(probeReq.args, { allowLazyFetch: false });
      }
    });

    it.each([
      ['core.sshCommand', 'echo ssh-ran'],
      ['core.alternateRefsCommand', 'echo alt-ran'],
      ['remote.origin.uploadpack', 'echo uploadpack-ran'],
      ['credential.helper', 'echo cred-ran'],
      ['core.gitProxy', 'echo proxy-ran'],
      ['remote.origin.vcs', 'evil'],
      ['remote.origin.proxy', 'http://proxy.test'],
      ['http.proxy', 'http://proxy.test'],
      ['url.https://example.test/.insteadOf', 'https://other.test/'],
    ])('refuses without running fetch when repo-local config sets %s', async (key, value) => {
      git(repo.root, ['config', key, value]);
      try {
        spawn.mockClear();
        const res = await resolveBase(repo.root, 'origin', 'main', false);
        expect(res).toEqual({
          base: '',
          fetchFailed: true,
          message: `Fetching main from origin failed: git refused: local config sets disallowed network option ${key.toLowerCase()}`,
        });

        const fetchCalls = spawn.mock.calls.filter(([, req]) => req.args.includes('fetch'));
        expect(fetchCalls).toEqual([]);
      } finally {
        git(repo.root, ['config', '--unset-all', key]);
      }
    });
  });

  it('planted violation (git posture): spawnFile rejects a bare git call when ENFORCE_GIT_POSTURE is true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchtopus-posture-'));
    try {
      const gitExe =
        process.platform === 'win32'
          ? (findGitOnPath(pathOf(process.env)) ?? 'C:\\Program Files\\Git\\cmd\\git.exe')
          : 'git';
      await expect(
        spawnFile('git', { file: gitExe, args: ['status'], cwd: dir, timeoutMs: 1000 }),
      ).rejects.toThrow(/lacks required arguments/);
    } finally {
      await removeDir(dir);
    }
  });

  it('no non-test module outside src/main/process/spawn.ts imports node:child_process', () => {
    const files = collectSourceFiles(join(root, 'src'));
    const violations = findChildProcessViolations(files, (f) =>
      readFileSync(join(root, f), 'utf8'),
    );
    expect(violations).toEqual([]);
  });

  it('planted violation (child_process scan): catches static, dynamic and require imports while allowing exceptions', () => {
    const syntheticFiles = [
      'src/main/process/spawn.ts',
      'src/main/example.test.ts',
      'src/renderer/Example.test.tsx',
      'src/shared/detector/test-helpers/fixtures.ts',
      'src/main/bad-static-import.ts',
      'src/main/bad-static-export.ts',
      'src/main/bad-dynamic.ts',
      'src/main/bad-require.ts',
      'src/renderer/bad-bare.tsx',
      'src/main/clean.ts',
    ];
    const contents: Record<string, string> = {
      'src/main/process/spawn.ts': "import { execFile } from 'node:child_process';",
      'src/main/example.test.ts': "import { execFileSync } from 'node:child_process';",
      'src/renderer/Example.test.tsx': "const cp = require('child_process');",
      'src/shared/detector/test-helpers/fixtures.ts':
        "import { execFileSync } from 'node:child_process';",
      'src/main/bad-static-import.ts': "import { spawn } from 'node:child_process';",
      'src/main/bad-static-export.ts': "export { spawn } from 'child_process';",
      'src/main/bad-dynamic.ts': "const cp = await import('node:child_process');",
      'src/main/bad-require.ts': "const cp = require('child_process');",
      'src/renderer/bad-bare.tsx': "const cp = await import('child_process');",
      'src/main/clean.ts': "import { spawnFile } from './process/spawn';",
    };

    expect(findChildProcessViolations(syntheticFiles, (f) => contents[f] ?? '')).toEqual([
      'src/main/bad-static-import.ts',
      'src/main/bad-static-export.ts',
      'src/main/bad-dynamic.ts',
      'src/main/bad-require.ts',
      'src/renderer/bad-bare.tsx',
    ]);
  });
});
