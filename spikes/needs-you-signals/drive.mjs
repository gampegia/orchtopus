// Building blocks for scenarios: start a background session, attach one PTY,
// type into it, and wait for screen text, hook events or `agents --json`
// changes. Every action is logged to steps.jsonl with the session id.
import { appendFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Screen } from '../m1-claude-code/lib/screen.mjs';
import {
  claude,
  claudeExe,
  cleanEnv,
  ensureDir,
  log,
  paths,
  readJsonl,
  scrub,
  sleep,
} from './lib.mjs';

const require = createRequire(import.meta.url);

export const KEYS = {
  enter: '\r',
  esc: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  tab: '\t',
  'ctrl-z': '\x1a',
};

export function mark(id, step, extra = {}) {
  log(paths.steps, { src: 'step', id, step, ...extra });
}

/** `claude --bg` with the product-like flags; returns the short id. */
export function startBg({
  settings = 'base',
  mode = 'manual',
  effort = 'low',
  prompt,
  extra = [],
}) {
  const args = [
    '--bg',
    '--settings',
    join(paths.settings, `${settings}.json`),
    '--model',
    'haiku',
    '--effort',
    effort,
    '--permission-mode',
    mode,
    ...extra,
  ];
  if (prompt) args.push(prompt);
  const t0 = Date.now();
  const r = claude(args);
  const out = r.stdout + r.stderr;
  const id = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(out)?.[1];
  log(paths.started, {
    id,
    t0,
    t1: Date.now(),
    argv: args.map(scrub),
    status: r.status,
    out: scrub(out),
  });
  if (!id) throw new Error(`no id from claude --bg: ${scrub(out)}`);
  mark(id, 'bg-started', { t0, t1: Date.now() });
  return { id, t0, t1: Date.now() };
}

export function stopAndRemove(id) {
  const s = claude(['stop', id]);
  const r = claude(['rm', id]);
  mark(id, 'removed', { stop: s.status, rm: r.status });
}

/** One app-owned `claude attach <id>` in ConPTY; screen changes go to screens/<name>.jsonl. */
export function attach(id, name, { cols = 120, rows = 40 } = {}) {
  const pty = require('node-pty');
  ensureDir(paths.screens);
  const file = join(paths.screens, `${name}.jsonl`);
  writeFileSync(file, '');
  const screen = new Screen(cols, rows);
  const proc = pty.spawn(claudeExe(), ['attach', id], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: paths.repo,
    env: cleanEnv(),
    useConpty: true,
  });
  let exited = false;
  proc.onData((d) => screen.write(d));
  proc.onExit(() => (exited = true));
  let last = '';
  const ticker = setInterval(() => {
    const text = screen.text();
    if (text !== last) {
      last = text;
      appendFileSync(file, JSON.stringify({ t: Date.now(), text }) + '\n');
    }
  }, 250);
  mark(id, 'attached', { name });
  const api = {
    text: () => screen.text(),
    get exited() {
      return exited;
    },
    async send(text) {
      proc.write(text);
      await sleep(600);
      proc.write('\r');
      mark(id, 'sent', { text });
    },
    key(k) {
      proc.write(KEYS[k] ?? k);
      mark(id, 'key', { key: k });
    },
    async waitScreen(re, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !exited) {
        if (re.test(screen.text())) return Date.now();
        await sleep(100);
      }
      return null;
    },
    snap(label) {
      writeFileSync(join(paths.screens, `${name}-${label}.txt`), screen.text() + '\n');
    },
    async close() {
      proc.write(KEYS['ctrl-z']);
      await sleep(1500);
      clearInterval(ticker);
      if (!exited) proc.kill();
      mark(id, 'detached', { name });
    },
  };
  return api;
}

/** Waits until a record in `file` with t >= since matches `pred`. */
export async function waitLog(file, pred, { since = 0, timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = readJsonl(file).find((r) => r.t >= since && pred(r));
    if (hit) return hit;
    await sleep(150);
  }
  return null;
}

export const forSession = (id) => (r) => (r.sid ?? '').startsWith(id) || r.id === id;

export const waitHook = (id, event, opts) =>
  waitLog(paths.hooks, (r) => forSession(id)(r) && r.event === event, opts);

/** Waits for an agents.jsonl change of session `id` (matched on poll end t1). */
export async function waitAgents(id, pred, { since = 0, timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = readJsonl(paths.agents).find((r) => r.id === id && r.t1 >= since && pred(r));
    if (hit) return hit;
    await sleep(150);
  }
  return null;
}

/** Latest agents.jsonl record of session `id` (current state as last polled). */
export function lastAgents(id) {
  return readJsonl(paths.agents)
    .filter((r) => r.id === id)
    .at(-1);
}

export function result(scenario, record) {
  log(join(paths.logs, 'results.jsonl'), { src: 'result', scenario, ...record });
  console.log(scenario, JSON.stringify(record));
}
