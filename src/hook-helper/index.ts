// The hook helper: one small command behind every Orchtopus hook and the status line (spec
// sections 2 and 5). Bundled to out/main/hook-helper.js and copied to <state>\bin\ by the app;
// the launcher there runs it with the Orchtopus executable in Node mode.
//
//   state         state hooks (SessionStart, Stop, …): always exit 0, no output
//   statusline    prints `ctx <n> %` or `ctx unknown`, then sends the envelope
//   pr-block      PreToolUse on mcp__ tools: denies PR and MR create or merge, locally
//   ask           PermissionRequest: opens a permission or question case and waits
//   check         PreToolUse on shell and edit tools: PR block, detector, danger hold
//   skill-check   PreSkillShellCommand: PR block, detector, release lookup; never waits
//   verify        for the guard: verifies signed answers, verdicts and hellos from stdin
//   classify      for the guard: the detector's verdict for a call on stdin
//
// It finds the state folder through ORCHTOPUS_STATE and its session through ORCHTOPUS_SESSION
// only. Every token-bearing request comes after a verified hello (spec 5.1). Every mode ends
// with process.exit right after its output is flushed (K8: a parser runtime can keep the event
// loop open for a second).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { detectPrCommand, PR_BLOCK_REASON } from '../shared/pr-block';
import { loadClassify } from './classify-port';
import { connect, endpointFrom, sendHook, stateFrom } from './connection';
import { buildEnvelope, liveBody } from './envelope';
import { child, parseObject } from './input';
import type { HelperIo, HelperResult } from './io';
import { runAsk } from './modes/ask';
import { runCheck } from './modes/check';
import { runClassify, runVerify } from './modes/guard-commands';
import { runSkillCheck } from './modes/skill-check';
import { spoolEnvelope } from './park-spool';
import { httpGet, httpPost } from './transport';

export type { HelperIo, HelperResult } from './io';
export type { GetFn, HttpResponse, PostFn } from './transport';
export { httpGet, httpPost } from './transport';
export { isProcessAlive } from './connection';

/** State events are fire and forget: hello and post each get this long. */
export const POST_TIMEOUT_MS = 500;
export const HOOK_EVENTS_PATH = '/v1/hooks/events';

/** Exit 2 blocks a PreToolUse call in Claude Code even without `onFailure: "block"`. */
export const PR_BLOCK_FAIL_EXIT = 2;

/** Modes that block the call when the helper itself fails. */
const BLOCKING_MODES: ReadonlySet<string> = new Set(['pr-block', 'check', 'skill-check']);

function statusText(input: Record<string, unknown> | null): string {
  const pct = child(input?.['context_window'], 'used_percentage');
  return typeof pct === 'number' && Number.isFinite(pct)
    ? `ctx ${String(Math.round(pct))} %`
    : 'ctx unknown';
}

/** Posts the body after a verified hello; true only for a 2xx answer within the timeout. */
async function deliver(io: HelperIo, body: string): Promise<boolean> {
  const endpoint = endpointFrom(io.env);
  if (endpoint === null) return false;
  try {
    const connection = await connect(io, endpoint, POST_TIMEOUT_MS);
    if (connection === null) return false;
    const response = await sendHook(
      io,
      connection,
      'POST',
      HOOK_EVENTS_PATH,
      body,
      POST_TIMEOUT_MS,
    );
    return response.status >= 200 && response.status < 300;
  } catch {
    return false;
  }
}

function prDenyOutput(): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: PR_BLOCK_REASON,
    },
  });
}

/**
 * The PR block for `mcp__` tools decides locally and never contacts the app. A command it
 * cannot read is blocked (non-zero exit, `onFailure: "block"`). A match is also spooled with
 * `fields.blocked`, without the command text.
 */
async function runPrBlock(io: HelperIo): Promise<HelperResult> {
  const input = parseObject(io.stdin);
  const command = child(input?.['tool_input'], 'command');
  if (input === null || typeof command !== 'string') {
    return {
      exitCode: PR_BLOCK_FAIL_EXIT,
      stdout: '',
      stderr: 'Orchtopus PR block could not read the shell command, so it blocked it.',
    };
  }
  const match = await detectPrCommand(command);
  if (match === null) return { exitCode: 0, stdout: '' };
  const paths = stateFrom(io.env);
  const envelope = buildEnvelope('hook', input, io.now());
  if (paths !== null && envelope !== null) {
    envelope.fields['blocked'] = match.kind;
    spoolEnvelope(paths, envelope);
  }
  return { exitCode: 0, stdout: prDenyOutput() };
}

/** `state` and `statusline`: never fail the user's work; exit 0 whatever happens. */
async function runEvent(io: HelperIo, mode: 'hook' | 'statusline'): Promise<HelperResult> {
  let stdout = '';
  try {
    const input = parseObject(io.stdin);
    if (mode === 'statusline') {
      const text = statusText(input);
      if (io.write === undefined) stdout = text;
      else io.write(text);
    }
    if (input === null) return { exitCode: 0, stdout };
    const envelope = buildEnvelope(mode, input, io.now());
    if (envelope === null) return { exitCode: 0, stdout };
    if (!(await deliver(io, liveBody(envelope, input)))) {
      const paths = stateFrom(io.env);
      // The spool gets the envelope alone: memory-only fields never reach the disk.
      if (paths !== null) spoolEnvelope(paths, envelope);
    }
  } catch {
    // A hook of Orchtopus never fails the user's work.
  }
  return { exitCode: 0, stdout };
}

export async function runHelper(io: HelperIo): Promise<HelperResult> {
  const startedAt = io.now();
  const mode = io.argv[0] ?? '';
  try {
    switch (mode) {
      case 'state':
        return await runEvent(io, 'hook');
      case 'statusline':
        return await runEvent(io, 'statusline');
      case 'pr-block':
        return await runPrBlock(io);
      case 'ask':
        return await runAsk(io, startedAt);
      case 'check':
        return await runCheck(io, startedAt);
      case 'skill-check':
        return await runSkillCheck(io, startedAt);
      case 'verify':
        return runVerify(io);
      case 'classify':
        return await runClassify(io);
      default:
        return { exitCode: 0, stdout: '' };
    }
  } catch {
    return BLOCKING_MODES.has(mode)
      ? { exitCode: PR_BLOCK_FAIL_EXIT, stdout: '', stderr: 'Orchtopus hook check failed.' }
      : { exitCode: 0, stdout: '' };
  }
}

/** Where `runMain` sends its output; `main()` uses the real process. */
export interface OutputSink {
  stdout(text: string, flushed: () => void): void;
  stderr(text: string): void;
  exit(code: number): void;
}

/** Runs one mode, writes its output and exits as soon as stdout is flushed (K8). */
export async function runMain(io: HelperIo, sink: OutputSink): Promise<void> {
  let result: HelperResult;
  try {
    result = await runHelper(io);
  } catch {
    const blocking = BLOCKING_MODES.has(io.argv[0] ?? '');
    result = { exitCode: blocking ? PR_BLOCK_FAIL_EXIT : 0, stdout: '' };
  }
  if (result.stderr !== undefined) sink.stderr(result.stderr);
  await new Promise<void>((resolve) => {
    sink.stdout(result.stdout, resolve);
  });
  sink.exit(result.exitCode);
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export function defaultIo(): HelperIo {
  return {
    argv: process.argv.slice(2),
    stdin: readStdin(),
    env: process.env,
    now: () => new Date(),
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    nonce: () => randomBytes(16).toString('hex'),
    get: httpGet,
    post: httpPost,
    readFile: (path) => readFileSync(path, 'utf8'),
    classify: loadClassify,
    write: (text) => {
      process.stdout.write(text);
    },
  };
}

const processSink: OutputSink = {
  stdout: (text, flushed) => {
    process.stdout.write(text, () => {
      flushed();
    });
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
  exit: (code) => {
    process.exit(code);
  },
};

function main(): void {
  const io = defaultIo();
  runMain(io, processSink).catch(() => {
    process.exit(BLOCKING_MODES.has(io.argv[0] ?? '') ? PR_BLOCK_FAIL_EXIT : 0);
  });
}

// Run only as the bundled entry, never when a test imports this module.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main();
}
