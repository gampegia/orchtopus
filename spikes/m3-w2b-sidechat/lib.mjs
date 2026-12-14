// Shared helpers for the M3 wave 2 side chat spike. Own scratch root and own
// test repo (`acme-web`), so it never touches the sessions of other spikes.
// Reuses the M1 harness for the clean child environment and the exe lookup.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendJsonl,
  claudeExe,
  cleanEnv,
  ensureDir,
  readJsonl,
  scrub,
  sleep,
  writeJson,
} from '../m1-claude-code/lib/common.mjs';

export { appendJsonl, readJsonl, scrub, sleep, writeJson };

const ROOT = join(tmpdir(), 'orchtopus-spike-w2b');
export const P = {
  root: ROOT,
  repo: join(ROOT, 'acme-web'),
  logs: ensureDir(join(ROOT, 'logs')),
  started: join(ROOT, 'logs', 'started.jsonl'),
};

/** Base flags of every session this spike starts. */
export const BASE = ['--model', 'haiku', '--effort', 'low'];
/** The side chat flags under test: no built-in tools, no MCP servers. */
export const SIDE = ['--tools', '', '--strict-mcp-config'];
/** Keeps a --bg session in the repo folder instead of a worktree (session-scoped). */
export const BG_SETTINGS = JSON.stringify({ worktree: { bgIsolation: 'none' } });

/** Runs `claude <args>` to completion (short commands: agents, stop, rm). */
export function claudeSync(args, timeoutMs = 60_000) {
  const r = spawnSync(claudeExe(), args, {
    cwd: P.repo,
    env: cleanEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * Starts `claude <args>` and collects stdout lines with their arrival time
 * (ms since spawn). With stream-json each line is parsed. `onEvent` sees every
 * parsed event as it arrives. Returns { child, done } where done resolves to
 * { code, ms, events, text, stderr }.
 */
export function runClaude(args, { onEvent, timeoutMs = 180_000 } = {}) {
  const t0 = Date.now();
  const child = spawn(claudeExe(), args, {
    cwd: P.repo,
    env: cleanEnv(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const events = [];
  let buf = '';
  let text = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    text += chunk;
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try {
        const ev = JSON.parse(line);
        ev._t = Date.now() - t0;
        events.push(ev);
        onEvent?.(ev);
      } catch {
        /* not JSON: kept in text */
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => (stderr += c));
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const done = new Promise((res) =>
    child.on('exit', (code) => {
      clearTimeout(timer);
      res({ code, ms: Date.now() - t0, events, text, stderr });
    }),
  );
  return { child, done };
}

/** Size and mtime of a session's transcript file, found by name only. Never read. */
export function transcriptStat(sessionId) {
  const base = join(homedir(), '.claude', 'projects');
  if (!sessionId || !existsSync(base)) return { exists: false };
  for (const dir of readdirSync(base)) {
    const f = join(base, dir, `${sessionId}.jsonl`);
    if (existsSync(f)) {
      const s = statSync(f);
      return { exists: true, size: s.size, mtime: s.mtime.toISOString() };
    }
  }
  return { exists: false };
}

/** `claude agents --json --all --cwd <acme-web>`. */
export function listAgents() {
  const r = claudeSync(['agents', '--json', '--all', '--cwd', P.repo]);
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { error: (r.stderr || r.stdout).slice(0, 300) };
  }
}

/** Facts from a stream-json run: init, result, assistant text. */
export function summarize(events) {
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
  const result = events.find((e) => e.type === 'result');
  return {
    sessionId: init?.session_id ?? result?.session_id,
    initTools: init?.tools,
    initMcpServers: init?.mcp_servers,
    initPermissionMode: init?.permissionMode,
    initModel: init?.model,
    initKeys: init ? Object.keys(init).filter((k) => k !== '_t') : undefined,
    resultSubtype: result?.subtype,
    isError: result?.is_error,
    answer: result?.result,
    usage: result?.usage,
    costUsd: result?.total_cost_usd,
    numTurns: result?.num_turns,
    durationMs: result?.duration_ms,
  };
}

/** Event types in order, consecutive repeats folded into `xN`. No content. */
export function eventOrder(events) {
  const names = events.map((e) => {
    if (e.type === 'stream_event') {
      const ev = e.event ?? {};
      const sub = ev.delta?.type ?? ev.content_block?.type;
      return `stream_event:${ev.type}${sub ? `/${sub}` : ''}`;
    }
    return `${e.type}${e.subtype ? `:${e.subtype}` : ''}`;
  });
  const out = [];
  for (const n of names) {
    const last = out[out.length - 1];
    if (last && last.n === n) last.c++;
    else out.push({ n, c: 1 });
  }
  return out.map((x) => (x.c > 1 ? `${x.n} x${x.c}` : x.n));
}

/** ms since spawn of the first text delta (time to first token). */
export function firstTokenMs(events) {
  return events.find(
    (e) => e.type === 'stream_event' && e.event?.delta?.type === 'text_delta',
  )?._t;
}

export function recordStarted(rec) {
  appendJsonl(P.started, rec);
}

export const streamFlags = ['-p', '--output-format', 'stream-json', '--verbose'];
