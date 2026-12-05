import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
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
  execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(),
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

// Literal user-facing messages (UI text style: one next step per sentence).
const MSG_MISSING =
  'gitleaks is missing. Install it with `winget install Gitleaks.Gitleaks`, then push again.';
const MSG_NAMES_COMMITS =
  'A name from your private names list appears in the commits you push. Remove it, then push again.';
const MSG_NAMES_REF =
  'A name from your private names list appears in a branch or tag name you push. Remove it, then push again.';
const MSG_NOT_UTF8 =
  'The private names list is not UTF-8 text. Save %APPDATA%\\Orchtopus-dev\\private-names.txt as UTF-8, then push again.';
const MSG_UNREADABLE =
  'The private names list could not be read. Check %APPDATA%\\Orchtopus-dev\\private-names.txt, then push again.';
const MSG_LOCALE =
  'The case-insensitive check for private names does not work in this shell (no UTF-8 locale). Update Git for Windows, then push again.';
const MSG_CYGPATH =
  'The path of %APPDATA% could not be converted, so the private names check cannot run. Check that Git for Windows is complete, then push again.';
const MSG_TAG_UNREADABLE =
  'The message of the annotated tag could not be read, so the private names check could not run. Fix the repository state, then push again.';
const msgLeak = (ref: string, rc: number): string =>
  `gitleaks stopped the push of ${ref} (exit ${String(rc)}). Read its output above, remove the secret from the commits (or add its fingerprint to .gitleaksignore if it is a false positive), then push again.`;
const msgGitleaksError = (ref: string): string =>
  `gitleaks reported an error while it scanned ${ref}, so the scan cannot be trusted. Fix the cause named above, then push again.`;
const msgRevList = (ref: string): string =>
  `git cannot list the commits to push for ${ref}. Fix the repository state, then push again.`;

function findRealGitleaks(): string | undefined {
  const probe = spawnSync('gitleaks', ['version'], { encoding: 'utf8', windowsHide: true });
  if (probe.status !== 0) return undefined;
  const where = spawnSync('where', ['gitleaks'], { encoding: 'utf8', windowsHide: true });
  const first = where.stdout.split(/\r?\n/)[0];
  return first ? dirname(first) : undefined;
}
const realGitleaksDir = findRealGitleaks();

let tmp: string;
let counter = 0;
const next = (): string => String(counter++);
beforeAll(() => {
  // realpath: on windows-latest tmpdir() is an 8.3 short path (RUNNER~1), but git reports long ones.
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'orch-prepush-')));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

type EnvOpts = {
  /** Which gitleaks is first on PATH: the fake, the real one, or none. */
  gitleaks: 'fake' | 'real' | 'none';
  exit?: number;
  output?: string;
  log?: string;
  appdata: string;
  ci?: boolean;
  /** Sets GITLEAKS_CONFIG and GITLEAKS_CONFIG_TOML to this value. */
  gitleaksConfig?: string;
  /** Sets GIT_CEILING_DIRECTORIES. */
  ceiling?: string;
  /** Extra environment variables for the child. */
  extraEnv?: Record<string, string>;
  /** Tools to shadow first on PATH: name to the sh script body that replaces it. */
  shadow?: Record<string, string>;
};

/** A folder with one sh script per tool, to put first on PATH. */
function shadowDir(tools: Record<string, string>): string {
  const dir = join(tmp, `shadow-${next()}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  }
  return dir;
}

/** The real git, for a shadow script that forwards most calls. */
const realGit = join(gitRoot, 'cmd', 'git.exe').replace(/\\/g, '/');

function sandboxEnv(o: EnvOpts): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(path|appdata|ci)$/i.test(k) || /^(git_|fake_|gitleaks_)/i.test(k)) continue;
    env[k] = v;
  }
  const extra: string[] = [];
  if (o.shadow) extra.push(shadowDir(o.shadow));
  if (o.gitleaks === 'fake') extra.push(shimDir);
  if (o.gitleaks === 'real' && realGitleaksDir) extra.push(realGitleaksDir);
  env.PATH = [...extra, ...gitPath].join(delimiter);
  env.APPDATA = o.appdata;
  env.GIT_CONFIG_GLOBAL = join(tmp, 'empty-gitconfig');
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (o.exit !== undefined) env.FAKE_GITLEAKS_EXIT = String(o.exit);
  if (o.output) env.FAKE_GITLEAKS_OUTPUT = o.output;
  if (o.log) env.FAKE_GITLEAKS_LOG = o.log;
  if (o.ci) env.CI = 'true';
  if (o.ceiling) env.GIT_CEILING_DIRECTORIES = o.ceiling;
  Object.assign(env, o.extraEnv);
  if (o.gitleaksConfig) {
    env.GITLEAKS_CONFIG = o.gitleaksConfig;
    env.GITLEAKS_CONFIG_TOML = o.gitleaksConfig;
  }
  return env;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

type Fixture = {
  dir: string;
  work: string;
  remote: string;
  base: string;
  appdata: string;
  env: NodeJS.ProcessEnv;
};

/**
 * A work repo with a bare remote and one pushed commit (`base`). No hooks installed.
 * The path has a space and a non-ASCII letter, like real profile paths.
 */
function makeRepo(name: string): Fixture {
  const dir = join(tmp, 'acme app Ä', `${name}-${next()}`);
  const work = join(dir, 'work');
  const remote = join(dir, 'remote.git');
  const appdata = join(dir, 'app data');
  mkdirSync(appdata, { recursive: true });
  const env = sandboxEnv({ gitleaks: 'none', appdata });
  git(tmp, ['init', '--bare', '-b', 'main', remote], env);
  git(tmp, ['init', '-b', 'main', work], env);
  // One write instead of five `git config` / `git remote add` spawns.
  appendFileSync(
    join(work, '.git', 'config'),
    [
      '[user]',
      '\tname = Demo Author',
      '\temail = demo@example.com',
      '[commit]',
      '\tgpgsign = false',
      '[tag]',
      '\tgpgsign = false',
      '[remote "origin"]',
      `\turl = ${remote.replace(/\\/g, '/')}`,
      '\tfetch = +refs/heads/*:refs/remotes/origin/*',
      '',
    ].join('\n'),
  );
  writeFileSync(join(work, 'readme.txt'), 'acme-app\n');
  git(work, ['add', '.'], env);
  git(work, ['commit', '-m', 'chore: init'], env);
  git(work, ['push', 'origin', 'main'], env);
  return { dir, work, remote, base: git(work, ['rev-parse', 'HEAD'], env), appdata, env };
}

/** Adds a second bare remote called `mirror`. */
function addMirror(f: Fixture): void {
  const mirror = join(f.dir, 'mirror.git');
  git(tmp, ['init', '--bare', '-b', 'main', mirror], f.env);
  git(f.work, ['remote', 'add', 'mirror', mirror], f.env);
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

/**
 * Leaves the current branch at a merge commit. `file` exists only in the merge result:
 * neither parent has it.
 */
function mergeWith(f: Fixture, file: string, content: string): string {
  const branch = git(f.work, ['rev-parse', '--abbrev-ref', 'HEAD'], f.env);
  git(f.work, ['checkout', '-b', `side-${next()}`], f.env);
  commit(f, 'side.txt', 'side\n');
  git(f.work, ['checkout', branch], f.env);
  commit(f, 'main.txt', 'main\n');
  const sideName = git(f.work, ['branch', '--list', 'side-*', '--format=%(refname:short)'], f.env)
    .split(/\r?\n/)
    .pop() as string;
  git(f.work, ['merge', '--no-ff', '--no-commit', sideName], f.env);
  writeFileSync(join(f.work, file), content);
  git(f.work, ['add', '.'], f.env);
  git(f.work, ['commit', '-m', 'chore: merge side'], f.env);
  return git(f.work, ['rev-parse', 'HEAD'], f.env);
}

function runHook(
  f: Fixture,
  lines: string[],
  o: Omit<EnvOpts, 'appdata'>,
  remoteArg: string = 'origin',
) {
  return spawnSync(sh, [hookSource, remoteArg, f.remote], {
    cwd: f.work,
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    env: sandboxEnv({ appdata: f.appdata, ...o }),
    windowsHide: true,
  });
}

type Call = { args: string[]; env: string[] };

function calls(log: string): Call[] {
  if (!existsSync(log)) return [];
  const out: Call[] = [];
  let cur: Call | undefined;
  for (const line of readFileSync(log, 'utf8').split(/\r?\n/)) {
    if (line === 'CALL') cur = { args: [], env: [] };
    else if (line === 'END' && cur) {
      out.push(cur);
      cur = undefined;
    } else if (cur) (line.startsWith('ENV ') ? cur.env : cur.args).push(line);
  }
  return out;
}

function logPath(): string {
  return join(tmp, `gitleaks-${next()}.log`);
}

const updateLine = (f: Fixture, head: string): string =>
  `refs/heads/main ${head} refs/heads/main ${f.base}`;

describe('pre-push gate', { timeout: 120_000 }, () => {
  it('has LF line endings and a shebang', () => {
    const text = readFileSync(hookSource, 'utf8');
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    expect(text).not.toContain('\r');
  });

  it('blocks when gitleaks is missing', () => {
    const f = makeRepo('missing');
    const head = commit(f, 'a.txt', 'one\n');
    const r = runHook(f, [updateLine(f, head)], { gitleaks: 'none' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(MSG_MISSING);
  });

  it('scans remote..local for an update', () => {
    const f = makeRepo('update');
    const head = commit(f, 'a.txt', 'one\n');
    const log = logPath();
    const r = runHook(f, [updateLine(f, head)], { gitleaks: 'fake', log });
    expect(r.status).toBe(0);
    const c = calls(log);
    expect(c).toHaveLength(1);
    expect(c[0]?.args).toEqual([
      'git',
      '--no-banner',
      '--redact',
      '--config',
      expect.stringMatching(/gitleaks\.toml$/),
      `--log-opts=--diff-merges=first-parent ${f.base}..${head}`,
    ]);
  });

  it('passes the rules file next to the gate and drops GITLEAKS_CONFIG variables', () => {
    const f = makeRepo('pinned');
    const head = commit(f, 'a.txt', 'one\n');
    const log = logPath();
    const r = runHook(f, [updateLine(f, head)], {
      gitleaks: 'fake',
      log,
      gitleaksConfig: join(f.work, 'elsewhere.toml'),
    });
    expect(r.status).toBe(0);
    const call = calls(log)[0] as Call;
    const config = call.args[call.args.indexOf('--config') + 1] as string;
    expect(existsSync(config)).toBe(true);
    expect(readFileSync(config, 'utf8')).toMatch(/useDefault\s*=\s*true/);
    expect(call.env).toEqual(['ENV GITLEAKS_CONFIG=unset', 'ENV GITLEAKS_CONFIG_TOML=unset']);
  });

  it('scans local --not --remotes=<remote> for a new branch', () => {
    const f = makeRepo('newbranch');
    git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
    const head = commit(f, 'a.txt', 'one\n');
    const log = logPath();
    const r = runHook(f, [`refs/heads/upload-fix ${head} refs/heads/upload-fix ${ZERO}`], {
      gitleaks: 'fake',
      log,
    });
    expect(r.status).toBe(0);
    expect(calls(log)[0]?.args).toContain(
      `--log-opts=--diff-merges=first-parent ${head} --not --remotes=origin`,
    );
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
    expect(calls(log)[0]?.args).toContain(
      `--log-opts=--diff-merges=first-parent ${head} --not --remotes=origin`,
    );
  });

  it('scans the full history when the remote is given as a URL', () => {
    const f = makeRepo('url');
    git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
    const head = commit(f, 'a.txt', 'one\n');
    const log = logPath();
    const r = runHook(
      f,
      [`refs/heads/upload-fix ${head} refs/heads/upload-fix ${ZERO}`],
      { gitleaks: 'fake', log },
      f.remote,
    );
    expect(r.status).toBe(0);
    expect(calls(log)[0]?.args).toContain(`--log-opts=--diff-merges=first-parent ${head}`);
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

  describe('gitleaks result', () => {
    const run = (name: string, o: Omit<EnvOpts, 'appdata' | 'gitleaks'>) => {
      const f = makeRepo(name);
      const head = commit(f, 'a.txt', 'one\n');
      return runHook(f, [updateLine(f, head)], { gitleaks: 'fake', log: logPath(), ...o });
    };

    it('blocks when gitleaks reports a leak', () => {
      const r = run('leak', { exit: 1 });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(msgLeak('refs/heads/main', 1));
    });

    it('blocks on any other non-zero exit', () => {
      const r = run('exit2', { exit: 2 });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(msgLeak('refs/heads/main', 2));
    });

    it('blocks when gitleaks exits 0 but reports an error', () => {
      const r = run('err', { exit: 0, output: '11:00PM ERR [git] fatal: bad revision' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(msgGitleaksError('refs/heads/main'));
    });

    it('blocks before gitleaks runs when git cannot list the range', () => {
      const f = makeRepo('revlist');
      const log = logPath();
      const missing = 'cd'.repeat(20);
      const r = runHook(f, [`refs/heads/main ${missing} refs/heads/main ${f.base}`], {
        gitleaks: 'fake',
        log,
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(msgRevList('refs/heads/main'));
      expect(calls(log)).toHaveLength(0);
    });
  });

  describe('scan range', () => {
    it('scans a commit that was pushed to another remote first', () => {
      const f = makeRepo('mirror');
      addMirror(f);
      mkdirSync(join(f.appdata, 'Orchtopus-dev'), { recursive: true });
      writeFileSync(join(f.appdata, 'Orchtopus-dev', 'private-names.txt'), 'zz-demo-private\n');
      git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
      const head = commit(f, 'a.txt', 'a note about zz-demo-private\n');
      git(f.work, ['push', 'mirror', 'upload-fix'], f.env);
      const r = runHook(f, [`refs/heads/upload-fix ${head} refs/heads/upload-fix ${ZERO}`], {
        gitleaks: 'fake',
        log: logPath(),
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(MSG_NAMES_COMMITS);
    });

    it('scans the changes made inside a merge commit', () => {
      const f = makeRepo('merge');
      mkdirSync(join(f.appdata, 'Orchtopus-dev'), { recursive: true });
      writeFileSync(join(f.appdata, 'Orchtopus-dev', 'private-names.txt'), 'zz-demo-private\n');
      const log = logPath();
      const head = mergeWith(f, 'evil.txt', 'a note about zz-demo-private\n');
      const r = runHook(f, [updateLine(f, head)], { gitleaks: 'fake', log });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(MSG_NAMES_COMMITS);
    });

    it('lets a clean merge commit pass', () => {
      const f = makeRepo('merge-clean');
      mkdirSync(join(f.appdata, 'Orchtopus-dev'), { recursive: true });
      writeFileSync(join(f.appdata, 'Orchtopus-dev', 'private-names.txt'), 'zz-demo-private\n');
      const head = mergeWith(f, 'ok.txt', 'acme-app\n');
      const r = runHook(f, [updateLine(f, head)], { gitleaks: 'fake', log: logPath() });
      expect(r.status).toBe(0);
    });
  });

  describe('private names file', () => {
    function withNames(f: Fixture, content: string | Buffer): void {
      mkdirSync(join(f.appdata, 'Orchtopus-dev'), { recursive: true });
      writeFileSync(join(f.appdata, 'Orchtopus-dev', 'private-names.txt'), content);
    }
    const names = (f: Fixture, head: string, o: Partial<EnvOpts> = {}) =>
      runHook(f, [updateLine(f, head)], { gitleaks: 'fake', log: logPath(), ...o });
    const expectBlocked = (r: ReturnType<typeof names>, message: string) => {
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(message);
      // The list entries are never printed.
      expect(r.stderr + r.stdout).not.toMatch(/zz-dem/i);
    };

    it('checks the private names file with CRLF and empty lines', () => {
      const f = makeRepo('names');
      withNames(f, 'zz-demo-private\r\n\r\n');
      const bad = commit(f, 'a.txt', 'a note about ZZ-Demo-Private here\n');
      expectBlocked(names(f, bad), MSG_NAMES_COMMITS);

      const g = makeRepo('names-clean');
      withNames(g, 'zz-demo-private\r\n\r\n');
      const good = commit(g, 'a.txt', 'a note about acme-app\n');
      expect(names(g, good).status).toBe(0);
    });

    it('checks commit messages too', () => {
      const f = makeRepo('names-msg');
      withNames(f, 'zz-demo-private\n');
      const bad = commit(f, 'a.txt', 'clean\n', 'docs: mention zz-demo-private');
      expectBlocked(names(f, bad), MSG_NAMES_COMMITS);

      const g = makeRepo('names-msg-clean');
      withNames(g, 'zz-demo-private\n');
      const good = commit(g, 'a.txt', 'clean\n', 'docs: mention acme-app');
      expect(names(g, good).status).toBe(0);
    });

    it('does not block on an empty names file', () => {
      const f = makeRepo('names-empty');
      withNames(f, '\r\n\r\n');
      const head = commit(f, 'a.txt', 'one\n');
      expect(names(f, head).status).toBe(0);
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
      expect(names(f, head).status).toBe(0);
    });

    it('reads a UTF-8 file with a byte order mark', () => {
      const bom = Buffer.from([0xef, 0xbb, 0xbf]);
      const f = makeRepo('names-bom');
      withNames(f, Buffer.concat([bom, Buffer.from('zz-demo-private\r\nother-name\r\n')]));
      const bad = commit(f, 'a.txt', 'a note about zz-demo-private\n');
      expectBlocked(names(f, bad), MSG_NAMES_COMMITS);

      const g = makeRepo('names-bom-clean');
      withNames(g, Buffer.concat([bom, Buffer.from('zz-demo-private\r\n')]));
      const good = commit(g, 'a.txt', 'a note about acme-app\n');
      expect(names(g, good).status).toBe(0);
    });

    it('stops the push when the file is UTF-16', () => {
      const f = makeRepo('names-utf16');
      withNames(f, Buffer.from('﻿zz-demo-private\r\n', 'utf16le'));
      const head = commit(f, 'a.txt', 'one\n');
      const log = logPath();
      expectBlocked(names(f, head, { log }), MSG_NOT_UTF8);
    });

    it('stops the push when the file cannot be read', () => {
      const f = makeRepo('names-unreadable');
      // A folder in place of the file: it exists but cannot be read as a file.
      mkdirSync(join(f.appdata, 'Orchtopus-dev', 'private-names.txt'), { recursive: true });
      const head = commit(f, 'a.txt', 'one\n');
      expectBlocked(names(f, head), MSG_UNREADABLE);
    });

    it('stops the push when the file is Windows-1252 text', () => {
      const f = makeRepo('names-latin1');
      withNames(f, Buffer.from('zz-demö-private\r\n', 'latin1'));
      const head = commit(f, 'a.txt', 'one\n');
      expectBlocked(names(f, head), MSG_NOT_UTF8);
    });

    it('stops the push when the shell has no UTF-8 locale', () => {
      const f = makeRepo('names-locale');
      withNames(f, 'zz-demo-private\n');
      const head = commit(f, 'a.txt', 'one\n');
      const broken = names(f, head, { extraEnv: { ORCHTOPUS_HOOK_LOCALE: 'C' } });
      expectBlocked(broken, MSG_LOCALE);
      expect(names(f, head).status).toBe(0);
    });

    it('stops the push when the path of APPDATA cannot be converted', () => {
      const f = makeRepo('names-cygpath');
      const head = commit(f, 'a.txt', 'one\n');
      const r = names(f, head, { shadow: { cygpath: 'exit 1' } });
      expectBlocked(r, MSG_CYGPATH);
    });

    it('stops the push when the message of an annotated tag cannot be read', () => {
      const f = makeRepo('names-tag-unreadable');
      withNames(f, 'zz-demo-private\n');
      git(f.work, ['tag', '-a', 'v1', '-m', 'release for acme-app'], f.env);
      const tag = git(f.work, ['rev-parse', 'v1'], f.env);
      const r = runHook(f, [`refs/tags/v1 ${tag} refs/tags/v1 ${ZERO}`], {
        gitleaks: 'fake',
        log: logPath(),
        shadow: { git: `[ "$1 $2" = "cat-file -p" ] && exit 1\nexec "${realGit}" "$@"` },
      });
      expectBlocked(r, MSG_TAG_UNREADABLE);
    });

    it('matches letters with umlauts regardless of case', () => {
      const f = makeRepo('names-umlaut');
      withNames(f, 'ZZ-DEMÖ-PRIVAT\n');
      const bad = commit(f, 'a.txt', 'a note about zz-demö-privat\n');
      const r = names(f, bad);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(MSG_NAMES_COMMITS);
    });

    it('matches a name in a non-ASCII file path', () => {
      const f = makeRepo('names-path');
      withNames(f, 'zz-demö\n');
      const bad = commit(f, 'zz-demö.txt', 'clean\n');
      const r = names(f, bad);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(MSG_NAMES_COMMITS);
    });

    it('checks the name of the pushed branch', () => {
      const f = makeRepo('names-ref');
      withNames(f, 'zz-demo-private\n');
      const head = commit(f, 'a.txt', 'clean\n');
      const r = runHook(f, [`refs/heads/main ${head} refs/heads/zz-demo-private-fix ${ZERO}`], {
        gitleaks: 'fake',
        log: logPath(),
      });
      expectBlocked(r, MSG_NAMES_REF);

      const ok = runHook(f, [`refs/heads/main ${head} refs/heads/report-export ${ZERO}`], {
        gitleaks: 'fake',
        log: logPath(),
      });
      expect(ok.status).toBe(0);
    });

    it('checks the message of an annotated tag but not its tagger', () => {
      const f = makeRepo('names-tag');
      withNames(f, 'zz-demo-private\n');
      git(f.work, ['tag', '-a', 'v1', '-m', 'release for zz-demo-private'], f.env);
      const bad = git(f.work, ['rev-parse', 'v1'], f.env);
      const r = runHook(f, [`refs/tags/v1 ${bad} refs/tags/v1 ${ZERO}`], {
        gitleaks: 'fake',
        log: logPath(),
      });
      expectBlocked(r, MSG_NAMES_COMMITS);

      const env = { ...f.env, GIT_COMMITTER_NAME: 'zz-demo-private' };
      git(f.work, ['tag', '-a', 'v2', '-m', 'release for acme-app'], env);
      const good = git(f.work, ['rev-parse', 'v2'], f.env);
      const ok = runHook(f, [`refs/tags/v2 ${good} refs/tags/v2 ${ZERO}`], {
        gitleaks: 'fake',
        log: logPath(),
      });
      expect(ok.status).toBe(0);
    });
  });

  describe('install', () => {
    function install(
      cwd: string,
      o: Partial<EnvOpts> & { args?: string[]; nodeArgs?: string[] } = {},
    ) {
      const { args, nodeArgs, ...rest } = o;
      return spawnSync(process.execPath, [...(nodeArgs ?? []), installer, ...(args ?? [])], {
        cwd,
        encoding: 'utf8',
        env: sandboxEnv({ gitleaks: 'none', appdata: join(tmp, 'install-appdata'), ...rest }),
        windowsHide: true,
      });
    }

    it('works from a worktree and a branch without the script is still gated', () => {
      const f = makeRepo('install');
      const wt = join(f.work, '..', 'wt');
      git(f.work, ['worktree', 'add', '-b', 'feature', wt], f.env);

      const r = install(wt);
      expect(r.status, r.stderr).toBe(0);

      const commonDir = resolve(f.work, '.git');
      const hooksDir = join(commonDir, 'orchtopus-hooks');
      const installed = join(hooksDir, 'pre-push');
      expect(readFileSync(installed, 'utf8')).toBe(readFileSync(hookSource, 'utf8'));
      expect(readFileSync(join(hooksDir, 'gitleaks.toml'), 'utf8')).toBe(
        readFileSync(join(repoRoot, 'scripts', 'git-hooks', 'gitleaks.toml'), 'utf8'),
      );
      const hooksPath = git(f.work, ['config', '--local', 'core.hooksPath'], f.env);
      expect(resolve(hooksPath)).toBe(resolve(hooksDir));

      // The worktree branch does not contain scripts/git-hooks/pre-push at all.
      expect(existsSync(join(wt, 'scripts'))).toBe(false);
      commit({ ...f, work: wt }, 'a.txt', 'one\n');

      const push = (o: Omit<EnvOpts, 'appdata'>) =>
        spawnSync('git', ['push', 'origin', 'feature'], {
          cwd: wt,
          encoding: 'utf8',
          env: sandboxEnv({ appdata: f.appdata, ...o }),
          windowsHide: true,
        });

      const log = logPath();
      const blocked = push({ gitleaks: 'fake', exit: 1, log });
      expect(blocked.status).not.toBe(0);
      expect(calls(log)).toHaveLength(1);
      expect(git(f.work, ['ls-remote', '--heads', 'origin', 'feature'], f.env)).toBe('');

      const noGitleaks = push({ gitleaks: 'none' });
      expect(noGitleaks.status).not.toBe(0);
      expect(noGitleaks.stderr).toContain(MSG_MISSING);

      const ok = push({ gitleaks: 'fake', exit: 0, log: logPath() });
      expect(ok.status, ok.stderr).toBe(0);
      expect(git(f.work, ['ls-remote', '--heads', 'origin', 'feature'], f.env)).not.toBe('');
    });

    it('is idempotent and refreshes a changed installed copy', () => {
      const f = makeRepo('install-twice');
      expect(install(f.work).status).toBe(0);
      const hooksDir = join(f.work, '.git', 'orchtopus-hooks');
      const installed = join(hooksDir, 'pre-push');
      writeFileSync(installed, '#!/bin/sh\nexit 0\n');
      expect(install(f.work).status).toBe(0);
      expect(readFileSync(installed, 'utf8')).toBe(readFileSync(hookSource, 'utf8'));
      // No temp files are left behind by the atomic write.
      expect(readdirSync(hooksDir).sort()).toEqual(['gitleaks.toml', 'pre-push']);
    });

    describe('a rename that fails', () => {
      // The preload makes every renameSync throw EPERM (a busy target on Windows). In
      // "equal" mode it first copies the file over the target, like a parallel installer
      // that finished a moment earlier.
      const preload = ['--import', pathToFileURL(join(shimDir, '..', 'fail-rename.mjs')).href];

      it('counts as installed when the target already has the new content', () => {
        const f = makeRepo('install-busy-equal');
        const r = install(f.work, { nodeArgs: preload, extraEnv: { FAKE_RENAME: 'equal' } });
        expect(r.status, r.stderr).toBe(0);
        const hooksDir = join(f.work, '.git', 'orchtopus-hooks');
        expect(readFileSync(join(hooksDir, 'pre-push'), 'utf8')).toBe(
          readFileSync(hookSource, 'utf8'),
        );
        expect(readdirSync(hooksDir).sort()).toEqual(['gitleaks.toml', 'pre-push']);
      });

      it('stops with one next step when the target is not right', () => {
        const f = makeRepo('install-busy-fail');
        const r = install(f.work, { nodeArgs: preload, extraEnv: { FAKE_RENAME: 'fail' } });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('could not be written');
        expect(r.stderr).toContain('run `npm run hooks:install` again');
        expect(readdirSync(join(f.work, '.git', 'orchtopus-hooks'))).toEqual([]);
      });
    });

    it('writes nothing when the installed copy and the config are already right', () => {
      const f = makeRepo('install-same');
      expect(install(f.work).status).toBe(0);
      const hooksDir = join(f.work, '.git', 'orchtopus-hooks');
      const old = new Date('2020-01-01T00:00:00Z');
      for (const name of ['pre-push', 'gitleaks.toml']) utimesSync(join(hooksDir, name), old, old);
      const config = join(f.work, '.git', 'config');
      utimesSync(config, old, old);

      const r = install(f.work);
      expect(r.status, r.stderr).toBe(0);
      for (const p of [join(hooksDir, 'pre-push'), join(hooksDir, 'gitleaks.toml'), config]) {
        expect(statSync(p).mtimeMs).toBe(old.getTime());
      }
    });

    it('skips in CI when asked to, but installs in CI without the flag', () => {
      const f = makeRepo('install-ci');
      const skipped = install(f.work, { args: ['--skip-in-ci'], ci: true });
      expect(skipped.status).toBe(0);
      expect(existsSync(join(f.work, '.git', 'orchtopus-hooks'))).toBe(false);
      const cfg = spawnSync('git', ['config', '--local', 'core.hooksPath'], {
        cwd: f.work,
        env: f.env,
        windowsHide: true,
      });
      expect(cfg.status).toBe(1);

      const forced = install(f.work, { ci: true });
      expect(forced.status, forced.stderr).toBe(0);
      expect(existsSync(join(f.work, '.git', 'orchtopus-hooks', 'pre-push'))).toBe(true);
    });

    it('skips a folder that is not the top level of its repository', () => {
      const f = makeRepo('install-nested');
      const sub = join(f.work, 'packages', 'acme-web');
      mkdirSync(sub, { recursive: true });
      const r = install(sub);
      expect(r.status).toBe(0);
      expect(r.stdout + r.stderr).toMatch(/not the top level/i);
      expect(existsSync(join(f.work, '.git', 'orchtopus-hooks'))).toBe(false);
    });

    it('does not fail outside a git repository', () => {
      const dir = join(tmp, `no-repo-${next()}`);
      mkdirSync(dir, { recursive: true });
      // The ceiling keeps a temp folder inside some repository out of play.
      const r = install(dir, { args: ['--skip-in-ci'], ceiling: dirname(dir) });
      expect(r.status).toBe(0);
      expect(r.stderr + r.stdout).toMatch(/not a git repository/i);
    });
  });

  describe.skipIf(!realGitleaksDir)(
    `real gitleaks${realGitleaksDir ? '' : ' (skipped: gitleaks is not installed)'}`,
    { timeout: 60_000 },
    () => {
      // The key is built at runtime so no secret-shaped literal sits in this file.
      const makeKey = (): string => {
        const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        return 'ghp_' + Array.from(randomBytes(36), (b) => alphabet[b % alphabet.length]).join('');
      };
      const installGate = (f: Fixture): void => {
        const r = spawnSync(process.execPath, [installer], {
          cwd: f.work,
          encoding: 'utf8',
          env: sandboxEnv({ gitleaks: 'none', appdata: f.appdata }),
          windowsHide: true,
        });
        expect(r.status, r.stderr).toBe(0);
      };
      const push = (f: Fixture, branch: string, o: Partial<EnvOpts> = {}) =>
        spawnSync('git', ['push', 'origin', branch], {
          cwd: f.work,
          encoding: 'utf8',
          env: sandboxEnv({ gitleaks: 'real', appdata: f.appdata, ...o }),
          windowsHide: true,
        });
      const remoteTip = (f: Fixture, branch: string): string =>
        git(f.work, ['ls-remote', '--heads', 'origin', branch], f.env).split(/\s/)[0] ?? '';

      it('finds a planted test key', () => {
        const f = makeRepo('real');
        installGate(f);
        const key = makeKey();

        git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
        commit(f, 'clean.txt', 'acme-app\n');
        const clean = push(f, 'upload-fix');
        expect(clean.status, clean.stderr).toBe(0);
        const pushedHead = git(f.work, ['rev-parse', 'HEAD'], f.env);

        commit(f, 'config.txt', `token = ${key}\n`);
        const leaky = push(f, 'upload-fix');
        expect(leaky.status).not.toBe(0);
        expect(leaky.stderr).toContain('gitleaks stopped the push');
        expect(leaky.stderr + leaky.stdout).not.toContain(key);
        expect(remoteTip(f, 'upload-fix')).toBe(pushedHead);
      });

      it('finds a key that exists only in a merge result', () => {
        const f = makeRepo('real-merge');
        installGate(f);
        git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
        mergeWith(f, 'config.txt', `token = ${makeKey()}\n`);
        const r = push(f, 'upload-fix');
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain('gitleaks stopped the push');
        expect(remoteTip(f, 'upload-fix')).toBe('');
      });

      it('finds a key first pushed to another remote', () => {
        const f = makeRepo('real-mirror');
        addMirror(f);
        installGate(f);
        git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
        commit(f, 'config.txt', `token = ${makeKey()}\n`);
        git(f.work, ['push', '--no-verify', 'mirror', 'upload-fix'], f.env);
        const r = push(f, 'upload-fix');
        expect(r.status).not.toBe(0);
        expect(remoteTip(f, 'upload-fix')).toBe('');
      });

      it('keeps the default rules when a .gitleaks.toml or GITLEAKS_CONFIG says otherwise', () => {
        const f = makeRepo('real-config');
        installGate(f);
        const other = join(f.work, '.gitleaks.toml');
        writeFileSync(
          other,
          [
            '[[rules]]',
            'id = "demo-only"',
            'description = "demo"',
            "regex = '''zz-never-matches-zz'''",
            '',
          ].join('\n'),
        );
        git(f.work, ['checkout', '-b', 'upload-fix'], f.env);
        commit(f, 'config.txt', `token = ${makeKey()}\n`);
        const r = push(f, 'upload-fix', { gitleaksConfig: other });
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain('gitleaks stopped the push');
      });
    },
  );
});
