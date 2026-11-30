import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// These tests spawn `sh`, so they belong to the process project of the test setup.
// `sh.exe` comes from the Git for Windows install, found through `git --exec-path`
// (not through PATH, where it may be missing or be another shell).

const repoRoot = join(import.meta.dirname, '..');
const hookSource = join(repoRoot, 'scripts', 'git-hooks', 'pre-push');
const installer = join(repoRoot, 'scripts', 'install-git-hooks.mjs');
const shimDir = join(import.meta.dirname, 'fixtures', 'fake-gitleaks');

const gitRoot = resolve(
  execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(),
  '..',
  '..',
  '..',
);
const sh = join(gitRoot, 'usr', 'bin', 'sh.exe');
const gitPath = [
  join(gitRoot, 'cmd'),
  join(gitRoot, 'mingw64', 'bin'),
  join(gitRoot, 'usr', 'bin'),
];

const ZERO = '0'.repeat(40);

function findRealGitleaks(): string | undefined {
  const probe = spawnSync('gitleaks', ['version'], { encoding: 'utf8' });
  if (probe.status !== 0) return undefined;
  const where = spawnSync('where', ['gitleaks'], { encoding: 'utf8' });
  const first = where.stdout.split(/\r?\n/)[0];
  return first ? dirname(first) : undefined;
}
const realGitleaksDir = findRealGitleaks();

let tmp: string;
let counter = 0;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'orch-prepush-'));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

type EnvOpts = {
  /** Which gitleaks is first on PATH: the fake, the real one, or none. */
  gitleaks: 'fake' | 'real' | 'none';
  exit?: number;
  log?: string;
  appdata: string;
  ci?: boolean;
};

function sandboxEnv(o: EnvOpts): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(path|appdata|ci)$/i.test(k) || k.startsWith('GIT_') || k.startsWith('FAKE_')) continue;
    env[k] = v;
  }
  const extra: string[] = [];
  if (o.gitleaks === 'fake') extra.push(shimDir);
  if (o.gitleaks === 'real' && realGitleaksDir) extra.push(realGitleaksDir);
  env.PATH = [...extra, ...gitPath].join(delimiter);
  env.APPDATA = o.appdata;
  env.GIT_CONFIG_GLOBAL = join(tmp, 'empty-gitconfig');
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (o.exit !== undefined) env.FAKE_GITLEAKS_EXIT = String(o.exit);
  if (o.log) env.FAKE_GITLEAKS_LOG = o.log;
  if (o.ci) env.CI = 'true';
  return env;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

type Fixture = {
  work: string;
  remote: string;
  base: string;
  appdata: string;
  env: NodeJS.ProcessEnv;
};

/** A work repo with a bare remote and one pushed commit (`base`). No hooks installed. */
function makeRepo(name: string): Fixture {
  const dir = join(tmp, `${name}-${String(counter++)}`);
  const work = join(dir, 'work');
  const remote = join(dir, 'remote.git');
  const appdata = join(dir, 'appdata');
  mkdirSync(appdata, { recursive: true });
  const env = sandboxEnv({ gitleaks: 'none', appdata });
  git(tmp, ['init', '--bare', '-b', 'main', remote], env);
  git(tmp, ['init', '-b', 'main', work], env);
  for (const [k, v] of [
    ['user.name', 'Demo Author'],
    ['user.email', 'demo@example.com'],
    ['commit.gpgsign', 'false'],
  ] as const) {
    git(work, ['config', k, v], env);
  }
  git(work, ['remote', 'add', 'origin', remote], env);
  writeFileSync(join(work, 'readme.txt'), 'acme-app\n');
  git(work, ['add', '.'], env);
  git(work, ['commit', '-m', 'chore: init'], env);
  git(work, ['push', 'origin', 'main'], env);
  return { work, remote, base: git(work, ['rev-parse', 'HEAD'], env), appdata, env };
}

function commit(
  f: Fixture,
  file: string,
  content: string,
  message = 'feat: change',
  env = f.env,
): string {
  writeFileSync(join(f.work, file), content);
  git(f.work, ['add', '.'], env);
  git(f.work, ['commit', '-m', message], env);
  return git(f.work, ['rev-parse', 'HEAD'], env);
}

function runHook(f: Fixture, lines: string[], o: Omit<EnvOpts, 'appdata'>) {
  return spawnSync(sh, [hookSource, 'origin', f.remote], {
    cwd: f.work,
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    env: sandboxEnv({ appdata: f.appdata, ...o }),
  });
}

function calls(log: string): string[][] {
  if (!existsSync(log)) return [];
  const out: string[][] = [];
  let cur: string[] | undefined;
  for (const line of readFileSync(log, 'utf8').split(/\r?\n/)) {
    if (line === 'CALL') cur = [];
    else if (line === 'END' && cur) {
      out.push(cur);
      cur = undefined;
    } else if (cur) cur.push(line);
  }
  return out;
}

function logPath(): string {
  return join(tmp, `gitleaks-${String(counter++)}.log`);
}

describe('pre-push gate', () => {
  it('has LF line endings and a shebang', () => {
    const text = readFileSync(hookSource, 'utf8');
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    expect(text).not.toContain('\r');
  });

  it('blocks when gitleaks is missing', () => {
    const f = makeRepo('missing');
    const head = commit(f, 'a.txt', 'one\n');
    const r = runHook(f, [`refs/heads/main ${head} refs/heads/main ${f.base}`], {
      gitleaks: 'none',
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('winget install Gitleaks.Gitleaks');
  });

  it('scans remote..local for an update', () => {
    const f = makeRepo('update');
    const head = commit(f, 'a.txt', 'one\n');
    const log = logPath();
    const r = runHook(f, [`refs/heads/main ${head} refs/heads/main ${f.base}`], {
      gitleaks: 'fake',
      log,
    });
    expect(r.status).toBe(0);
    const c = calls(log);
    expect(c).toHaveLength(1);
    expect(c[0]?.[0]).toBe('git');
    expect(c[0]).toContain(`--log-opts=${f.base}..${head}`);
  });

  it('scans local --not --remotes for a new branch', () => {
    const f = makeRepo('newbranch');
    git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
    const head = commit(f, 'a.txt', 'one\n');
    const log = logPath();
    const r = runHook(f, [`refs/heads/upload-fix ${head} refs/heads/upload-fix ${ZERO}`], {
      gitleaks: 'fake',
      log,
    });
    expect(r.status).toBe(0);
    expect(calls(log)[0]).toContain(`--log-opts=${head} --not --remotes`);
  });

  it('falls back for an unknown remote sha', () => {
    const f = makeRepo('unknown');
    const head = commit(f, 'a.txt', 'one\n');
    const log = logPath();
    const unknown = 'ab'.repeat(20);
    const r = runHook(f, [`refs/heads/main ${head} refs/heads/main ${unknown}`], {
      gitleaks: 'fake',
      log,
    });
    expect(r.status).toBe(0);
    expect(calls(log)[0]).toContain(`--log-opts=${head} --not --remotes`);
  });

  it('skips a delete push', () => {
    const f = makeRepo('delete');
    const log = logPath();
    const r = runHook(f, [`(delete) ${ZERO} refs/heads/old-branch ${f.base}`], {
      gitleaks: 'fake',
      log,
    });
    expect(r.status).toBe(0);
    expect(calls(log)).toHaveLength(0);
  });

  it('scans every pushed ref', () => {
    const f = makeRepo('multi');
    const a = commit(f, 'a.txt', 'one\n');
    git(f.work, ['checkout', '-b', 'report-export'], f.env);
    const b = commit(f, 'b.txt', 'two\n');
    const log = logPath();
    const r = runHook(
      f,
      [
        `refs/heads/main ${a} refs/heads/main ${f.base}`,
        `refs/heads/report-export ${b} refs/heads/report-export ${ZERO}`,
      ],
      { gitleaks: 'fake', log },
    );
    expect(r.status).toBe(0);
    expect(calls(log)).toHaveLength(2);
  });

  it('blocks when gitleaks reports a leak', () => {
    const f = makeRepo('leak');
    const head = commit(f, 'a.txt', 'one\n');
    const r = runHook(f, [`refs/heads/main ${head} refs/heads/main ${f.base}`], {
      gitleaks: 'fake',
      exit: 1,
      log: logPath(),
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/gitleaks/i);
    expect(r.stderr).toContain('push again');
  });

  describe('private names file', () => {
    function withNames(f: Fixture, content: string): void {
      mkdirSync(join(f.appdata, 'Orchtopus-dev'), { recursive: true });
      writeFileSync(join(f.appdata, 'Orchtopus-dev', 'private-names.txt'), content);
    }
    const line = (f: Fixture, head: string): string =>
      `refs/heads/main ${head} refs/heads/main ${f.base}`;

    it('checks the private names file with CRLF and empty lines', () => {
      const f = makeRepo('names');
      withNames(f, 'zz-demo-private\r\n\r\n');
      const bad = commit(f, 'a.txt', 'a note about ZZ-Demo-Private here\n');
      const blocked = runHook(f, [line(f, bad)], { gitleaks: 'fake', log: logPath() });
      expect(blocked.status).not.toBe(0);
      expect(blocked.stderr).toMatch(/private names/i);

      const g = makeRepo('names-clean');
      withNames(g, 'zz-demo-private\r\n\r\n');
      const good = commit(g, 'a.txt', 'a note about acme-app\n');
      const passed = runHook(g, [line(g, good)], { gitleaks: 'fake', log: logPath() });
      expect(passed.status).toBe(0);
    });

    it('checks commit messages too', () => {
      const f = makeRepo('names-msg');
      withNames(f, 'zz-demo-private\n');
      const bad = commit(f, 'a.txt', 'clean\n', 'docs: mention zz-demo-private');
      const r = runHook(f, [line(f, bad)], { gitleaks: 'fake', log: logPath() });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/private names/i);
    });

    it('does not block on an empty names file', () => {
      const f = makeRepo('names-empty');
      withNames(f, '\r\n\r\n');
      const head = commit(f, 'a.txt', 'one\n');
      const r = runHook(f, [line(f, head)], { gitleaks: 'fake', log: logPath() });
      expect(r.status).toBe(0);
    });

    it('author lines are not scanned', () => {
      const f = makeRepo('names-author');
      withNames(f, 'zz-demo-private\n');
      const env = {
        ...f.env,
        GIT_AUTHOR_NAME: 'zz-demo-private',
        GIT_COMMITTER_NAME: 'zz-demo-private',
      };
      const head = commit(f, 'a.txt', 'one\n', 'feat: change', env);
      const r = runHook(f, [line(f, head)], { gitleaks: 'fake', log: logPath() });
      expect(r.status).toBe(0);
    });
  });

  describe('install', () => {
    function install(cwd: string, o: Partial<EnvOpts> & { args?: string[] } = {}) {
      const { args, ...rest } = o;
      return spawnSync(process.execPath, [installer, ...(args ?? [])], {
        cwd,
        encoding: 'utf8',
        env: sandboxEnv({ gitleaks: 'none', appdata: join(tmp, 'install-appdata'), ...rest }),
      });
    }

    it('works from a worktree and a branch without the script is still gated', () => {
      const f = makeRepo('install');
      const wt = join(f.work, '..', 'wt');
      git(f.work, ['worktree', 'add', '-b', 'feature', wt], f.env);

      const r = install(wt);
      expect(r.status, r.stderr).toBe(0);

      const commonDir = resolve(f.work, '.git');
      const installed = join(commonDir, 'orchtopus-hooks', 'pre-push');
      expect(existsSync(installed)).toBe(true);
      expect(readFileSync(installed, 'utf8')).toBe(readFileSync(hookSource, 'utf8'));
      const hooksPath = git(f.work, ['config', '--local', 'core.hooksPath'], f.env);
      expect(resolve(hooksPath)).toBe(resolve(commonDir, 'orchtopus-hooks'));

      // The worktree branch does not contain scripts/git-hooks/pre-push at all.
      expect(existsSync(join(wt, 'scripts'))).toBe(false);
      commit({ ...f, work: wt }, 'a.txt', 'one\n');

      const push = (o: Omit<EnvOpts, 'appdata'>) =>
        spawnSync('git', ['push', 'origin', 'feature'], {
          cwd: wt,
          encoding: 'utf8',
          env: sandboxEnv({ appdata: f.appdata, ...o }),
        });

      const log = logPath();
      const blocked = push({ gitleaks: 'fake', exit: 1, log });
      expect(blocked.status).not.toBe(0);
      expect(calls(log)).toHaveLength(1);
      expect(git(f.work, ['ls-remote', '--heads', 'origin', 'feature'], f.env)).toBe('');

      const noGitleaks = push({ gitleaks: 'none' });
      expect(noGitleaks.status).not.toBe(0);
      expect(noGitleaks.stderr).toContain('winget install Gitleaks.Gitleaks');

      const ok = push({ gitleaks: 'fake', exit: 0, log: logPath() });
      expect(ok.status, ok.stderr).toBe(0);
      expect(git(f.work, ['ls-remote', '--heads', 'origin', 'feature'], f.env)).not.toBe('');
    });

    it('is idempotent and refreshes the installed copy', () => {
      const f = makeRepo('install-twice');
      expect(install(f.work).status).toBe(0);
      const installed = join(f.work, '.git', 'orchtopus-hooks', 'pre-push');
      writeFileSync(installed, '#!/bin/sh\nexit 0\n');
      expect(install(f.work).status).toBe(0);
      expect(readFileSync(installed, 'utf8')).toBe(readFileSync(hookSource, 'utf8'));
    });

    it('skips in CI when asked to', () => {
      const f = makeRepo('install-ci');
      const r = install(f.work, { args: ['--skip-in-ci'], ci: true });
      expect(r.status).toBe(0);
      expect(existsSync(join(f.work, '.git', 'orchtopus-hooks'))).toBe(false);
      const cfg = spawnSync('git', ['config', '--local', 'core.hooksPath'], {
        cwd: f.work,
        env: f.env,
      });
      expect(cfg.status).toBe(1);
    });

    it('does not fail outside a git repository', () => {
      const dir = join(tmp, `no-repo-${String(counter++)}`);
      mkdirSync(dir, { recursive: true });
      const r = install(dir, { args: ['--skip-in-ci'] });
      expect(r.status).toBe(0);
      expect(r.stderr + r.stdout).toMatch(/not a git repository/i);
    });
  });

  it.skipIf(!realGitleaksDir)(
    `real gitleaks finds a planted test key${realGitleaksDir ? '' : ' (skipped: gitleaks is not installed)'}`,
    () => {
      const f = makeRepo('real');
      const installed = spawnSync(process.execPath, [installer], {
        cwd: f.work,
        encoding: 'utf8',
        env: sandboxEnv({ gitleaks: 'none', appdata: f.appdata }),
      });
      expect(installed.status, installed.stderr).toBe(0);
      const realEnv = sandboxEnv({ gitleaks: 'real', appdata: f.appdata });

      // The key is built at runtime so no secret-shaped literal sits in this file.
      const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      const key =
        'ghp_' + Array.from(randomBytes(36), (b) => alphabet[b % alphabet.length]).join('');

      git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
      commit(f, 'clean.txt', 'acme-app\n');
      const clean = spawnSync('git', ['push', 'origin', 'upload-fix'], {
        cwd: f.work,
        encoding: 'utf8',
        env: realEnv,
      });
      expect(clean.status, clean.stderr).toBe(0);
      const pushedHead = git(f.work, ['rev-parse', 'HEAD'], f.env);

      commit(f, 'config.txt', `token = ${key}\n`);
      const leaky = spawnSync('git', ['push', 'origin', 'upload-fix'], {
        cwd: f.work,
        encoding: 'utf8',
        env: realEnv,
      });
      expect(leaky.status).not.toBe(0);
      expect(leaky.stderr).toContain('gitleaks stopped the push');
      expect(leaky.stderr + leaky.stdout).not.toContain(key);
      const remoteHead = git(f.work, ['ls-remote', '--heads', 'origin', 'upload-fix'], f.env).split(
        /\s/,
      )[0];
      expect(remoteHead).toBe(pushedHead);
    },
    60_000,
  );
});
