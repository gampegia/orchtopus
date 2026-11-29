// Shared helpers for the "needs you" signals spike. Everything a run writes
// lives in %TEMP%\orchtopus-spike-signals (override: ORCH_SIGNALS_ROOT).
//
// Hooks and the status line run inside background sessions, whose environment
// comes from the Claude Code supervisor, not from this shell. So every hook
// command gets the log folder as an argument instead of an env variable.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(
  process.env.ORCH_SIGNALS_ROOT ?? join(tmpdir(), 'orchtopus-spike-signals'),
);

export const paths = {
  root: ROOT,
  repo: join(ROOT, 'acme-app'),
  config: join(ROOT, 'config'),
  settings: join(ROOT, 'config', 'settings'),
  policy: join(ROOT, 'config', 'policy.json'),
  token: join(ROOT, 'config', 'token.txt'),
  logs: join(ROOT, 'logs'),
  hooks: join(ROOT, 'logs', 'hooks.jsonl'),
  http: join(ROOT, 'logs', 'http.jsonl'),
  status: join(ROOT, 'logs', 'statusline.jsonl'),
  agents: join(ROOT, 'logs', 'agents.jsonl'),
  steps: join(ROOT, 'logs', 'steps.jsonl'),
  started: join(ROOT, 'logs', 'started.jsonl'),
  screens: join(ROOT, 'logs', 'screens'),
};

export const PORT = Number(process.env.ORCH_SIGNALS_PORT ?? 47623);
export const fwd = (p) => p.replaceAll('\\', '/');

export function ensureDir(p) {
  mkdirSync(p, { recursive: true });
  return p;
}

/** One JSON line with a millisecond wall-clock time `t` (all sources share it). */
export function log(file, record) {
  ensureDir(dirname(file));
  appendFileSync(file, JSON.stringify({ t: Date.now(), ...record }) + '\n');
}

export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  ensureDir(dirname(file));
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

/** Environment for child `claude` processes, without the parent session's variables. */
export function cleanEnv(extra = {}) {
  const drop = (k) =>
    k === 'CLAUDECODE' ||
    k === 'CLAUDE_PID' ||
    k === 'ELECTRON_RUN_AS_NODE' ||
    k === 'ANTHROPIC_BASE_URL' ||
    k.startsWith('CLAUDE_CODE_') ||
    k.startsWith('CLAUDE_AGENT_SDK_') ||
    k.startsWith('CLAUDE_PREVIEW_');
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop(k))),
    ...extra,
  };
}

let exe;
export function claudeExe() {
  if (exe) return exe;
  const r = spawnSync('where', ['claude'], { encoding: 'utf8' });
  exe = r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.toLowerCase().endsWith('.exe'));
  return exe ?? 'claude';
}

export function claude(args, { cwd = paths.repo, timeoutMs = 120_000 } = {}) {
  const t0 = Date.now();
  const r = spawnSync(claudeExe(), args, {
    cwd,
    env: cleanEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ms: Date.now() - t0 };
}

/** Async `claude agents --json --all --cwd <repo>`; resolves with timing. */
export function agentsJson() {
  return new Promise((res) => {
    const t0 = Date.now();
    const p = spawn(claudeExe(), ['agents', '--json', '--all', '--cwd', paths.repo], {
      cwd: paths.repo,
      env: cleanEnv(),
      windowsHide: true,
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => {
      const t1 = Date.now();
      try {
        res({ t0, t1, list: JSON.parse(out) });
      } catch {
        res({ t0, t1, error: out.slice(0, 300) });
      }
    });
  });
}

/** Ids of background sessions this harness started. */
export function startedIds() {
  return [
    ...new Set(
      readJsonl(paths.started)
        .map((r) => r.id)
        .filter(Boolean),
    ),
  ];
}

export function scrub(text) {
  return String(text)
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/"\s]+/gi, '%USERPROFILE%')
    .replace(/\/c\/Users\/[^/"\s]+/gi, '%USERPROFILE%');
}

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out['--'] = argv.slice(i + 1);
      break;
    }
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
      else {
        out[a.slice(2)] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
