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
import { helperParserHost, loadClassify } from './classify-port';
import { connect, endpointFrom, sendHook, stateFrom } from './connection';
import { buildEnvelope, liveBody } from './envelope';
import { child, parseObject } from './input';
import { BLOCK_EXIT, isRefusal, type HelperIo, type HelperResult } from './io';
import { runAsk } from './modes/ask';
import { runCheck } from './modes/check';
import { runClassify, runVerify } from './modes/guard-commands';
import { runSkillCheck } from './modes/skill-check';
import { preToolUseDeny } from './modes/common';
import { spoolBlocked, spoolEnvelope } from './park-spool';
import { httpGet, httpPost } from './transport';

export { BLOCK_EXIT } from './io';
export type { HelperIo, HelperResult } from './io';
export type { GetFn, HttpResponse, PostFn } from './transport';
export { httpGet, httpPost } from './transport';
export { isProcessAlive } from './connection';

/** State events are fire and forget: hello and post each get this long. */
export const POST_TIMEOUT_MS = 500;
export const HOOK_EVENTS_PATH = '/v1/hooks/events';

/** Modes that block the call when the helper itself fails. */
const BLOCKING_MODES: ReadonlySet<string> = new Set(['pr-block', 'check', 'skill-check']);

function statusText(input: Record<string, unknown> | null): string {
  const pct = child(input?.['context_window'], 'used_percentage');
  return typeof pct === 'number' && Number.isFinite(pct)
    ? `ctx ${String(Math.round(pct))} %`
    : 'ctx unknown';
}

/** Posts the body after a verified hello; true only for a 2xx answer within the timeout. */
type Delivery = { kind: 'delivered' } | { kind: 'refused'; status: number } | { kind: 'failed' };

/**
 * Posts the body after a verified hello. A 4xx is the app's final refusal (401 and 403: this
 * session may not post it), never spooled: the spool import would store it anyway. Only an
 * app that cannot be reached, a network error or a 5xx (503 before ready included) is `failed`.
 */
async function deliver(io: HelperIo, body: string): Promise<Delivery> {
  const endpoint = endpointFrom(io.env);
  if (endpoint === null) return { kind: 'failed' };
  try {
    const connection = await connect(io, endpoint, POST_TIMEOUT_MS);
    if (connection === null) return { kind: 'failed' };
    const response = await sendHook(
      io,
      connection,
      'POST',
      HOOK_EVENTS_PATH,
      body,
      POST_TIMEOUT_MS,
    );
    if (response.status >= 200 && response.status < 300) return { kind: 'delivered' };
    if (isRefusal(response.status)) return { kind: 'refused', status: response.status };
    return { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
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
      exitCode: BLOCK_EXIT,
      stdout: '',
      stderr: 'Orchtopus PR block could not read the shell command, so it blocked it.',
    };
  }
  const toolName = input['tool_name'];
  const shellTool = toolName === 'PowerShell' ? 'PowerShell' : 'Bash';
  const match = await detectPrCommand(
    command,
    shellTool,
    io.parsers ?? helperParserHost(stateFrom(io.env)),
  );
  if (match === null) return { exitCode: 0, stdout: '' };
  spoolBlocked(io, input, match.kind);
  return preToolUseDeny(PR_BLOCK_REASON);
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
    const delivery = await deliver(io, liveBody(envelope, input));
    if (delivery.kind === 'refused') {
      // Only the status: never the envelope, a command, a prompt or a token.
      return {
        exitCode: 0,
        stdout,
        stderr: `Orchtopus did not record this hook event: the app refused it (HTTP ${String(delivery.status)}).`,
      };
    }
    if (delivery.kind === 'failed') {
      const paths = stateFrom(io.env);
      // The spool gets the envelope alone: memory-only fields never reach the disk.
      if (paths !== null) spoolEnvelope(paths, envelope);
    }
  } catch {
    // A hook of Orchtopus never fails the user's work.
  }
  return { exitCode: 0, stdout };
}

/** Shown when a blocking mode fails inside the helper; the call is blocked. */
export const HELPER_FAILED_MESSAGE = 'Orchtopus hook check failed.';

/** Never rejects: the one catch for every mode. */
export async function runHelper(io: HelperIo): Promise<HelperResult> {
  const mode = io.argv[0] ?? '';
  try {
    const startedAt = io.now();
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
      ? { exitCode: BLOCK_EXIT, stdout: '', stderr: HELPER_FAILED_MESSAGE }
      : { exitCode: 0, stdout: '' };
  }
}

/** Where `runMain` sends its output; `main()` uses the real process. */
export interface OutputSink {
  stdout(text: string, flushed: () => void): void;
  stderr(text: string, flushed: () => void): void;
  exit(code: number): void;
}

/**
 * Runs one mode, writes its output and exits as soon as stderr and stdout are both flushed
 * (K8: a parser runtime can keep the event loop open for a second).
 */
export async function runMain(io: HelperIo, sink: OutputSink): Promise<void> {
  try {
    const result = await runHelper(io);
    const stderr = result.stderr ?? '';
    await Promise.all([
      new Promise<void>((resolve) => {
        if (stderr === '') resolve();
        else sink.stderr(stderr, resolve);
      }),
      new Promise<void>((resolve) => {
        sink.stdout(result.stdout, resolve);
      }),
    ]);
    sink.exit(result.exitCode);
  } catch {
    // Writing the answer failed: a blocking mode fails closed.
    sink.exit(BLOCKING_MODES.has(io.argv[0] ?? '') ? BLOCK_EXIT : 0);
  }
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export function defaultIo(): HelperIo {
  let cachedParsers: ReturnType<typeof helperParserHost> | undefined;
  const io: HelperIo = {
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
    get parsers() {
      cachedParsers ??= helperParserHost(stateFrom(process.env));
      return cachedParsers;
    },
    classify: () => loadClassify(io),
    write: (text) => {
      process.stdout.write(text);
    },
  };
  return io;
}

const processSink: OutputSink = {
  stdout: (text, flushed) => {
    process.stdout.write(text, () => {
      flushed();
    });
  },
  stderr: (text, flushed) => {
    process.stderr.write(text, () => {
      flushed();
    });
  },
  exit: (code) => {
    process.exit(code);
  },
};

function main(): void {
  const io = defaultIo();
  // runMain fails closed itself; this is the last resort if even that throws.
  runMain(io, processSink).catch(() => {
    process.exit(BLOCKING_MODES.has(io.argv[0] ?? '') ? BLOCK_EXIT : 0);
  });
}

// Run only as the bundled entry, never when a test imports this module.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main();
}
