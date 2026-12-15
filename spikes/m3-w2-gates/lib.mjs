// Shared helpers for the M3 wave 2 gate mechanics spike. Everything a run writes
// lives in %TEMP%\orchtopus-spike-gates (override: ORCH_GATES_ROOT), never in the repo.
// Based on spikes/needs-you-signals/lib.mjs and drive.mjs.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Screen } from '../m1-claude-code/lib/screen.mjs';

export const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(process.env.ORCH_GATES_ROOT ?? join(tmpdir(), 'orchtopus-spike-gates'));
export const paths = {
  root: ROOT,
  repo: join(ROOT, 'acme-app'),
  settings: join(ROOT, 'config', 'settings'),
  logs: join(ROOT, 'logs'),
  hooks: join(ROOT, 'logs', 'hooks.jsonl'),
  steps: join(ROOT, 'logs', 'steps.jsonl'),
  started: join(ROOT, 'logs', 'started.jsonl'),
  screens: join(ROOT, 'logs', 'screens'),
};
export const fwd = (p) => p.replaceAll('\\', '/');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ensureDir(p) {
  mkdirSync(p, { recursive: true });
  return p;
}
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
export function writeJson(file, v) {
  ensureDir(dirname(file));
  writeFileSync(file, JSON.stringify(v, null, 2) + '\n');
}

/** Environment for child `claude` processes, without the parent session's variables. */
export function cleanEnv() {
  const drop = (k) =>
    k === 'CLAUDECODE' ||
    k === 'CLAUDE_PID' ||
    k === 'ELECTRON_RUN_AS_NODE' ||
    k === 'ANTHROPIC_BASE_URL' ||
    k.startsWith('CLAUDE_CODE_') ||
    k.startsWith('CLAUDE_AGENT_SDK_') ||
    k.startsWith('CLAUDE_PREVIEW_');
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop(k)));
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

export function claude(args, { timeoutMs = 120_000 } = {}) {
  const t0 = Date.now();
  const r = spawnSync(claudeExe(), args, {
    cwd: paths.repo,
    env: cleanEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), t0, t1: Date.now() };
}

export const scrub = (s) =>
  String(s)
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/"\s]+/gi, '%USERPROFILE%')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<session>');

export const mark = (id, step, extra = {}) => log(paths.steps, { id, step, ...extra });

/** `claude --bg` with haiku / low / manual and one settings variant; returns the short id. */
export function startBg(settings, prompt, extra = []) {
  const args = [
    '--bg',
    '--settings',
    join(paths.settings, `${settings}.json`),
    '--model',
    'haiku',
    '--effort',
    'low',
    '--permission-mode',
    'manual',
    ...extra,
  ];
  if (prompt) args.push(prompt);
  const r = claude(args);
  const id = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(r.out)?.[1];
  log(paths.started, { id, settings, t0: r.t0, t1: r.t1, status: r.status, out: scrub(r.out) });
  if (!id) throw new Error(`no id from claude --bg: ${scrub(r.out)}`);
  mark(id, 'bg-started', { settings, prompt, t0: r.t0, t1: r.t1 });
  return id;
}

export function stopAndRemove(id) {
  const s = claude(['stop', id]);
  const r = claude(['rm', id]);
  mark(id, 'removed', { stop: s.status, rm: r.status });
}

export const forSession = (id) => (r) => String(r.sid ?? '').startsWith(id);
export const hooksOf = (id) => readJsonl(paths.hooks).filter(forSession(id));

export async function waitHook(id, pred, { since = 0, timeoutMs = 90_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = hooksOf(id).find((r) => r.t >= since && pred(r));
    if (hit) return hit;
    await sleep(200);
  }
  return null;
}

/** One `claude attach <id>` in ConPTY, as the app holds one per session. */
export function attach(id, name) {
  const pty = createRequire(import.meta.url)('node-pty');
  ensureDir(paths.screens);
  const screen = new Screen(120, 40);
  const proc = pty.spawn(claudeExe(), ['attach', id], {
    name: 'xterm-256color',
    cols: 120,
    rows: 40,
    cwd: paths.repo,
    env: cleanEnv(),
    useConpty: true,
  });
  proc.onData((d) => screen.write(d));
  mark(id, 'attached', { name });
  return {
    text: () => screen.text(),
    /** Text then Enter, the way the app's PTY delivery types a turn. */
    async send(text) {
      proc.write(text);
      await sleep(600);
      const t = Date.now();
      proc.write('\r');
      mark(id, 'sent', { text, enterAt: t });
      return t;
    },
    async waitScreen(re, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (re.test(screen.text())) return Date.now();
        await sleep(150);
      }
      return null;
    },
    snap(label) {
      writeFileSync(join(paths.screens, `${name}-${label}.txt`), scrub(screen.text()) + '\n');
    },
    async close() {
      proc.write('\x1a');
      await sleep(1500);
      try {
        proc.kill();
      } catch {
        // already gone
      }
      mark(id, 'detached', { name });
    },
  };
}

/** Short event list for a session: event name plus the fields a test cares about. */
export function timeline(id) {
  const hs = hooksOf(id);
  const t0 = hs[0]?.t ?? 0;
  return hs.map((h) => {
    const i = h.input;
    const o = { dt: ((h.t - t0) / 1000).toFixed(2), event: h.event };
    if (i.tool_name) o.tool = i.tool_name;
    if (i.notification_type) o.type = i.notification_type;
    if ('stop_hook_active' in i) o.stop_hook_active = i.stop_hook_active;
    if (h.out) o.hookOut = h.out;
    return o;
  });
}
