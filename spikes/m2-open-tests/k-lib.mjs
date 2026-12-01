// Shared helpers for the K1 to K11 plan checks (spikes/m2-open-tests/k*.mjs).
// Everything a run writes lives in <scratch> = %TEMP%\orchtopus-spike-m2open (deleted by cleanup.mjs).
// Sessions run in the trusted M1 test project <scratch-m1>\acme-app (a throwaway git repository with a
// local bare remote); `--bg` and interactive sessions need a trusted folder, and trusting a new
// folder would write ~/.claude.json, which the checks must not do.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  cpSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Screen } from '../m1-claude-code/lib/screen.mjs';
import {
  claudeExe,
  cleanEnv,
  ensureDir,
  paths as m1Paths,
  sleep,
} from '../m1-claude-code/lib/common.mjs';
import { assertLocalRemotes as assertLocalRemotesRaw } from '../mods-vs-hooks/lib.mjs';

export { claudeExe, cleanEnv, ensureDir, sleep };
export { appendJsonl, parseArgs, readJsonl, scrub } from '../m1-claude-code/lib/common.mjs';

const require = createRequire(import.meta.url);

export const HERE = resolve(dirname(fileURLToPath(import.meta.url)));
export const REPO_ROOT = resolve(HERE, '..', '..');
export const ROOT = process.env.ORCH_M2OPEN_ROOT ?? join(tmpdir(), 'orchtopus-spike-m2open');
export const TEST_REPO = m1Paths.repo;
export const HOME = homedir();
export const STAND_IN = join(HERE, 'k-stand-in-hook.mjs');
export const PROBE_MOD = join(HERE, 'mods', 'k2-probe');

/** `<scratch>\<name>`, created. */
export function kdir(name) {
  return ensureDir(join(ROOT, name));
}

export const fwd = (p) => p.replaceAll('\\', '/');

/** Home-relative form of a path (`~/…`) when it is under the home folder, else the path itself. */
export function homeRel(p) {
  const f = fwd(p);
  const h = fwd(HOME);
  return f.toLowerCase().startsWith(h.toLowerCase() + '/') ? `~${f.slice(h.length)}` : f;
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);
const hashFile = (f) => (existsSync(f) ? sha(readFileSync(f)) : 'absent');

/**
 * Hashes of what a check must not change: user settings, the user JSON (volatile: Claude Code updates
 * counters in it on every start, so its stable parts are compared key by key), the repo's
 * `.claude/settings*.json` and the listing of `~/.claude/dev-mods`.
 */
export function snapshot() {
  const userJson = join(HOME, '.claude.json');
  const parts = (() => {
    try {
      const j = JSON.parse(readFileSync(userJson, 'utf8'));
      return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, sha(JSON.stringify(v))]));
    } catch {
      return {};
    }
  })();
  const dotClaude = join(TEST_REPO, '.claude');
  const repoSettings = {};
  if (existsSync(dotClaude))
    for (const f of readdirSync(dotClaude).filter((n) => /^settings.*\.json$/.test(n)))
      repoSettings[f] = hashFile(join(dotClaude, f));
  const devMods = join(HOME, '.claude', 'dev-mods');
  return {
    userSettings: hashFile(join(HOME, '.claude', 'settings.json')),
    userJson: hashFile(userJson),
    userJsonKeys: parts,
    repoSettings,
    devMods: existsSync(devMods) ? readdirSync(devMods).sort() : [],
  };
}

/** What differs between two snapshots, as short strings. Empty array: nothing changed. */
export function diffSnapshots(a, b) {
  const out = [];
  if (a.userSettings !== b.userSettings) out.push('~/.claude/settings.json CHANGED');
  if (JSON.stringify(a.repoSettings) !== JSON.stringify(b.repoSettings))
    out.push(`repo .claude/settings*.json changed: ${JSON.stringify(b.repoSettings)}`);
  if (JSON.stringify(a.devMods) !== JSON.stringify(b.devMods))
    out.push(`~/.claude/dev-mods listing changed: ${JSON.stringify(b.devMods)}`);
  const keys = new Set([...Object.keys(a.userJsonKeys), ...Object.keys(b.userJsonKeys)]);
  const changed = [...keys].filter((k) => a.userJsonKeys[k] !== b.userJsonKeys[k]);
  if (changed.length)
    out.push(`~/.claude.json keys changed (Claude Code bookkeeping): ${changed.join(', ')}`);
  return out;
}

/**
 * Re-creates the M1 test project when it is missing (something else cleans the shared %TEMP% scratch;
 * the folder's trust entry in ~/.claude.json stays valid because it is keyed by path), then refuses
 * to run unless every remote is local.
 */
export function assertLocalRemotes() {
  if (!existsSync(join(TEST_REPO, '.git'))) {
    spawnSync(process.execPath, [join(HERE, '..', 'm1-claude-code', 'setup.mjs')], {
      stdio: 'inherit',
    });
  }
  assertLocalRemotesRaw();
}

/** Claude Code arguments every check uses. */
export const BASE_ARGS = ['--model', 'haiku', '--effort', 'low'];

/** An exec-form settings hook running the stand-in. */
export function standInHook(mode, dir, label, extra = {}, args = []) {
  return {
    type: 'command',
    command: process.execPath,
    args: [STAND_IN, mode, '--dir', dir, '--label', label, ...args],
    timeout: 150,
    ...extra,
  };
}

export function writeSettings(file, value) {
  ensureDir(dirname(file));
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

/** Reads a JSON-lines file; missing file gives []. */
export function readLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
}

/** True while the process exists (`process.kill(pid, 0)` does not throw). */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits until `fn()` is truthy or the timeout passes; returns the value or undefined. */
export async function until(fn, timeoutMs, stepMs = 200) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= end) return undefined;
    await sleep(stepMs);
  }
}

const KEYS = {
  enter: '\r',
  esc: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  tab: '\t',
  'ctrl-c': '\x03',
};

/**
 * An interactive `claude` in a ConPTY with a screen model. `t0` and every time are epoch ms.
 * Never types into an open dialog on its own: the caller decides what to send.
 */
export function startPty({ name, args, cwd = TEST_REPO, env = {}, cols = 120, rows = 40 }) {
  const pty = require('node-pty');
  const dir = kdir('pty');
  const rawFile = join(dir, `${name}.raw`);
  writeFileSync(rawFile, '');
  const screen = new Screen(cols, rows);
  const proc = pty.spawn(claudeExe(), args, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env: cleanEnv(env),
    useConpty: true,
  });
  const t0 = Date.now();
  let exit;
  proc.onData((d) => {
    appendFileSync(rawFile, d);
    screen.write(d);
  });
  const exited = new Promise((r) =>
    proc.onExit((e) => {
      exit = { ...e, at: Date.now() };
      r(exit);
    }),
  );
  const snaps = [];
  const api = {
    t0,
    proc,
    screen,
    get exit() {
      return exit;
    },
    exited,
    text: () => screen.text(),
    send(text) {
      proc.write(text);
      return Date.now();
    },
    key(k) {
      proc.write(KEYS[k] ?? k);
      return Date.now();
    },
    async waitFor(re, timeoutMs = 30_000) {
      const rx = re instanceof RegExp ? re : new RegExp(re, 'm');
      const hit = await until(() => (rx.test(screen.text()) ? Date.now() : 0), timeoutMs, 150);
      return hit;
    },
    snap(label) {
      const file = join(dir, `${name}-${label}.txt`);
      writeFileSync(file, `${screen.text()}\n`);
      snaps.push(file);
      return screen.text();
    },
    async close() {
      if (!exit) {
        try {
          proc.kill();
        } catch {
          // already gone
        }
        await Promise.race([exited, sleep(5000)]);
      }
    },
  };
  return api;
}

/**
 * `claude -p` with stream-json output; resolves with { status, ms, events, stdout, stderr }.
 * `args` is the full argument list after `claude`.
 */
export function runPrint({ args, cwd = TEST_REPO, env = {}, timeoutMs = 240_000 }) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn(claudeExe(), args, { cwd, env: cleanEnv(env), windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (status) => {
      clearTimeout(timer);
      const events = stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return undefined;
          }
        })
        .filter(Boolean);
      resolveRun({ status, ms: Date.now() - started, events, stdout, stderr });
    });
  });
}

/**
 * One `claude -p --input-format stream-json` process fed several user turns (the next turn goes in when
 * the previous `result` event arrived). Resolves with the events and, per turn, the index where it ended.
 */
export function runTurns({ args, turns, cwd = TEST_REPO, env = {}, timeoutMs = 300_000 }) {
  return new Promise((resolveRun) => {
    const child = spawn(
      claudeExe(),
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        ...args,
      ],
      { cwd, env: cleanEnv(env), windowsHide: true },
    );
    const events = [];
    const turnEnds = [];
    let buf = '';
    let next = 0;
    let stderr = '';
    const send = () => {
      if (next >= turns.length) {
        child.stdin.end();
        return;
      }
      child.stdin.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: turns[next++] } })}\n`,
      );
    };
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          events.push(msg);
          if (msg.type === 'result') {
            turnEnds.push(events.length);
            send();
          }
        } catch {
          // not JSON
        }
      }
    });
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveRun({ status, events, turnEnds, stderr });
    });
    send();
  });
}

/** Tool calls, tool results and the final text of a stream-json run, as short lines. */
export function summarize(events) {
  const lines = [];
  let session;
  for (const msg of events) {
    if (msg.type === 'system' && msg.subtype === 'init') {
      session = msg.session_id;
      lines.push(
        `init: mode=${msg.permissionMode} plugins=${(msg.plugins ?? [])
          .map((p) => p.source ?? p.name)
          .filter((s) => !String(s).includes('@builtin'))
          .join(',')}`,
      );
    }
    for (const part of msg.message?.content ?? []) {
      if (part.type === 'tool_use')
        lines.push(`tool_use ${part.name}: ${JSON.stringify(part.input).slice(0, 200)}`);
      if (part.type === 'tool_result') {
        const t = typeof part.content === 'string' ? part.content : JSON.stringify(part.content);
        lines.push(`tool_result${part.is_error ? ' (error)' : ''}: ${t.slice(0, 250)}`);
      }
    }
    if (msg.type === 'result') lines.push(`result: ${String(msg.result ?? '').slice(0, 250)}`);
  }
  return { session, lines };
}

/** Copies the probe mod to <scratch>\mods\k2-probe (Claude Code writes type files next to a loaded mod). */
export function installProbeMod() {
  const target = join(kdir('mods'), 'k2-probe');
  rmSync(target, { recursive: true, force: true });
  cpSync(PROBE_MOD, target, { recursive: true });
  return target;
}

/**
 * One `claude -p` session with the K2 probe mod loaded and activated through the `env` key of --settings.
 * `env` entries become ORCH_K_*; `settings` is merged over the generated settings; the probe writes
 * probe-<n>.json into `dir` (one file per Bash call that contains K_PROBE).
 */
export async function probeSession({
  name,
  dir,
  env = {},
  settings = {},
  prompt,
  mode = 'default',
  extraArgs = [],
  timeoutMs = 240_000,
}) {
  assertLocalRemotes();
  const mod = installProbeMod();
  const file = writeSettings(join(dir, `${name}.settings.json`), {
    ...settings,
    env: { ORCH_K_RUN: '1', ORCH_K_DIR: dir, ...env, ...(settings.env ?? {}) },
  });
  const debug = join(dir, `${name}.debug.log`);
  const res = await runPrint({
    args: [
      '-p',
      ...BASE_ARGS,
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      mode,
      '--debug-file',
      debug,
      '--settings',
      file,
      '--plugin-dir',
      mod,
      ...extraArgs,
      prompt,
    ],
    timeoutMs,
  });
  const records = readdirSync(dir)
    .filter((f) => /^probe-\d+\.json$/.test(f))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  const sum = summarize(res.events);
  writeFileSync(join(dir, `${name}.stream.jsonl`), res.stdout);
  return { ...res, ...sum, records, debug, settingsFile: file };
}

/** `claude agents --json --all --cwd <repo>`; returns the parsed list or { error }. */
export async function agents(cwd = TEST_REPO) {
  return new Promise((resolveRun) => {
    const child = spawn(claudeExe(), ['agents', '--json', '--all', '--cwd', cwd], {
      cwd,
      env: cleanEnv(),
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.end();
    child.on('close', () => {
      try {
        resolveRun(JSON.parse(out));
      } catch {
        resolveRun({ error: err || out });
      }
    });
  });
}

/**
 * `claude --bg` in the test project with --model haiku --effort low. Records the id in
 * `<scratch>\started.jsonl` for cleanup.mjs. Resolves with { id, out }.
 */
export function startBg({ name, args = [], prompt }) {
  assertLocalRemotes();
  const res = spawnSync(
    claudeExe(),
    ['--bg', ...BASE_ARGS, '--name', name, ...args, ...(prompt ? [prompt] : [])],
    { cwd: TEST_REPO, env: cleanEnv(), encoding: 'utf8', timeout: 120_000, windowsHide: true },
  );
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const id = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(out)?.[1];
  noteStarted({ name, id, status: res.status });
  return { id, out: out.trim(), status: res.status };
}

/** Appends one record to `<scratch>\started.jsonl` so cleanup.mjs can stop and remove the session. */
export function noteStarted(record) {
  ensureDir(ROOT);
  appendFileSync(join(ROOT, 'started.jsonl'), `${JSON.stringify(record)}\n`);
}

export {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  cpSync,
  join,
};
