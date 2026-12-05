// The Orchtopus guard mod (spec 2.3, 5.1; EV-I3, EV-I18, EV-I19). The app writes it to
// <state>\mods\orchtopus-guard\ and loads it as the first --plugin-dir of every Orchtopus
// session, so it sees each tool call before the user's mods and their answers after them.
//
// Passive unless ORCHTOPUS_SESSION is set (only the session's --settings `env` sets it): every
// hook then reads that variable and calls next(e). Active:
//   tool.call   shell, mcp__ and edit tools: PR block locally; then the app's detector through
//               POST /v1/danger/classify (or the helper's `classify` when the app cannot be
//               reached). A hold opens the danger case and long-polls it; only a verified
//               signed allow passes. Everything else denies with the park reason.
//   tool.check, tool.judge, tool.run   an inner allow or { result } for a PR or dangerous call
//               without a claimed release becomes a deny.
//   plugin.register   a mod that decides on tool calls loads only when its id and its deciding
//               patterns are on the session's mods-allowed.json.
//   process.run, env.set   other mods' PR or dangerous processes and ORCHTOPUS_* variables are
//               refused and audited.
//
// The guard verifies through the hook helper (`verify` with stdin through $.process.run, K2):
// it holds no verifier of its own. Every $.process.run sets timeoutMs and sits in a try/catch;
// a throw or a timeout parks the call. The validator wants every hook and every .catch handler
// as a function declared at the top of this file, every on() event as a string literal and
// every $.env.get name as a literal (mods guard spike Q4, K2).
import type { OpenCaseRequest } from '../shared/api-types';
import type { Verdict } from '../shared/cases';
import { HOOK_TOKEN_PATTERN } from '../shared/capabilities';
import { capParkCommand, PARK_REASON, parseParkRecord } from '../shared/park-record';
import type { ParkRecord, ParkRecordReason } from '../shared/park-record';
import { detectPrCommand, PR_BLOCK_REASON } from '../shared/pr-block';
import { redact } from '../shared/redact';
import {
  hookTokenSegments,
  isSafeId,
  SESSION_FILE_LAYOUT,
  sessionDirSegments,
  STATE_LAYOUT,
  stateJoin,
} from '../shared/state-layout';
import type { SignedAnswer, SignedVerdict } from '../shared/signed-types';
import { SHELL_TOOLS, toolInputDigestText } from '../shared/tool-input';
import { HOLD_DEADLINE_S, POLL_S } from '../main/timings';

/** The guard's plugin name (its plugin.json) and its id as a --plugin-dir mod. */
export const GUARD_NAME = 'orchtopus-guard';
export const GUARD_ID = 'orchtopus-guard@inline';

/** Hook patterns that can decide on a tool call; equal to DECIDING_PATTERNS of fallback-c.ts. */
export const GUARD_DECIDING_PATTERNS: readonly string[] = [
  'tool.call',
  'tool.check',
  'tool.judge',
  'tool.run',
  'classic.PreToolUse',
  'classic.PermissionRequest',
  'plugin.register',
];

/** The longest a guard's child process may run (K2: the guard sets it, at most 8 s). */
export const HELPER_TIMEOUT_MS = 8_000;
/** The pause before hello and a re-sent open request after a failure (as the helper). */
export const RETRY_PAUSE_MS = 1_000;
/** The part of the hook's 10 s budget the guard never spends on sleeps. */
export const BUDGET_RESERVE_MS = 4_000;
/** The longest one pause outside the hook budget (a ping run) lasts, below HELPER_TIMEOUT_MS. */
export const IDLE_MAX_S = 5;
/** The most tool_use_ids the guard remembers a verdict for. */
export const MEMO_MAX = 500;

/** Why a mod is refused at load time. */
export const MOD_REFUSED =
  'This mod decides on commands and Orchtopus did not check it before the session started, so it is off in this session.';
/** Why another mod's process run is refused. */
export const PROCESS_REFUSED =
  'Orchtopus does not let mods run this command. Ask the user to run it, so Orchtopus can show it first.';
/** Why an env.set of an Orchtopus variable is refused. */
export const ENV_REFUSED = 'This variable belongs to Orchtopus.';

const SHELL_AND_MCP = { tool: ['Bash', 'PowerShell', /^mcp__/] };
const EDIT_TOOLS = { tool: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] };

/** Keys of a tool.call event that are not the tool's arguments. */
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  'tool',
  'tool_use_id',
  'agentId',
  'requestMeta',
  'consent',
]);

// ---- The mods API as far as the guard uses it ----

type GuardEvent = Record<string, unknown>;

interface ProcessRunResult {
  exitCode: number;
  stdout: string;
}

interface FetchResponse {
  status: number;
  text: string;
}

interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

interface ProcessRunInit {
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export interface GuardApi {
  env: { get(name: string): Promise<string | undefined> };
  fs: { read(path: string): Promise<unknown>; write(path: string, text: string): Promise<void> };
  http: { fetch(url: string, init?: FetchInit): Promise<FetchResponse> };
  process: { run(argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult> };
  clock: {
    now(): Promise<number>;
    sleep(ms: number, options?: { signal?: AbortSignal }): Promise<void>;
  };
  session: { cwd(): Promise<string> };
}

export interface GuardNext {
  (e: GuardEvent): Promise<unknown>;
  readonly origin?: { plugin?: string; tier?: string };
  readonly called?: boolean;
  readonly signal?: AbortSignal;
  readonly budget?: { readonly remainingMs: number };
}

type GuardHook = ($: GuardApi, e: GuardEvent, next: GuardNext) => Promise<unknown>;
export type GuardOn = (
  event: string,
  matcherOrHook: unknown,
  hook?: GuardHook,
) => { catch(handler: GuardHook): unknown };

// ---- Small pure helpers ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function parseObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string') return null;
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isVerdict(value: unknown): value is Verdict {
  if (!isRecord(value)) return false;
  if (value['kind'] === 'pass') return true;
  if (value['kind'] === 'hold') return isStringList(value['ruleIds']);
  if (value['kind'] === 'hard-block') {
    return typeof value['ruleId'] === 'string' && typeof value['reason'] === 'string';
  }
  return false;
}

/** 32 lowercase hex characters from the environment's random source. */
function freshNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 of the text as UTF-8, in lowercase hex (crypto.subtle has only digest). */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isShell(tool: string): boolean {
  return SHELL_TOOLS.includes(tool);
}

/** The tool's arguments of a tool.call or tool.run event: every key but the reserved ones. */
export function callInputOf(e: GuardEvent): Record<string, unknown> {
  return Object.fromEntries(Object.entries(e).filter(([key]) => !RESERVED_KEYS.has(key)));
}

/** What a card or a park record shows for a call: the command, or the tool and its file. */
function displayText(tool: string, input: unknown): string {
  const command = isRecord(input) ? input['command'] : undefined;
  if (isShell(tool) && typeof command === 'string') return command;
  const file = isRecord(input) ? (input['file_path'] ?? input['notebook_path']) : undefined;
  return typeof file === 'string' ? `${tool} ${file}` : tool;
}

/** An argv as one Bash line, so the detector reads another mod's process run. */
function argvText(argv: readonly string[]): string {
  return argv
    .map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/["\\$`]/g, '\\$&')}"`))
    .join(' ');
}

/** The deciding patterns of a mod's registrations; a glob or negation may select them all. */
export function decidingOf(events: readonly string[]): string[] {
  const deciding = events.filter(
    (pattern) =>
      GUARD_DECIDING_PATTERNS.includes(pattern) || pattern.includes('*') || pattern.startsWith('!'),
  );
  return [...new Set(deciding)];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

// ---- Session configuration ----

interface GuardConfig {
  sessionId: string;
  /** False when the state folder or the system folder is unusable: nothing can be classified. */
  usable: boolean;
  state: string;
  apiFile: string;
  tokenFile: string;
  parkedDir: string;
  modsAllowedFile: string;
  guardDir: string;
  launcher: string;
  cmdExe: string;
  pingExe: string;
}

/** A drive path without characters cmd.exe reads as syntax (the launcher runs through it). */
const DRIVE_PATH = /^[A-Za-z]:[\\/][^"\0\r\n&|^%<>]*$/;

/** Null without ORCHTOPUS_SESSION: the guard is passive. */
async function guardConfig($: GuardApi): Promise<GuardConfig | null> {
  let session: string | undefined;
  let state: string | undefined;
  let systemRoot: string | undefined;
  try {
    session = await $.env.get('ORCHTOPUS_SESSION');
    state = await $.env.get('ORCHTOPUS_STATE');
    systemRoot = await $.env.get('SystemRoot');
  } catch {
    return null;
  }
  if (session === undefined || session === '') return null;
  const root = state ?? '';
  const usable = isSafeId(session) && DRIVE_PATH.test(root) && DRIVE_PATH.test(systemRoot ?? '');
  const sessionId = isSafeId(session) ? session : 'unknown';
  return {
    sessionId,
    usable,
    state: root,
    apiFile: stateJoin(root, STATE_LAYOUT.apiFile),
    tokenFile: usable ? stateJoin(root, hookTokenSegments(sessionId)) : '',
    parkedDir: stateJoin(root, STATE_LAYOUT.parkedDir),
    modsAllowedFile: usable
      ? stateJoin(stateJoin(root, sessionDirSegments(sessionId)), SESSION_FILE_LAYOUT.modsAllowed)
      : '',
    guardDir: stateJoin(root, STATE_LAYOUT.guardDir),
    launcher: stateJoin(root, STATE_LAYOUT.launcher),
    cmdExe: stateJoin(systemRoot ?? '', ['System32', 'cmd.exe']),
    pingExe: stateJoin(systemRoot ?? '', ['System32', 'PING.EXE']),
  };
}

// ---- The helper through $.process.run ----

/** Runs the hook helper through the launcher; its stdout, or null for any failure. */
async function runHelper(
  $: GuardApi,
  cfg: GuardConfig,
  args: readonly string[],
  stdin: string,
): Promise<string | null> {
  if (!cfg.usable) return null;
  try {
    const result = await $.process.run([cfg.cmdExe, '/d', '/c', cfg.launcher, ...args], {
      env: { ORCHTOPUS_STATE: cfg.state, ORCHTOPUS_SESSION: cfg.sessionId },
      stdin,
      timeoutMs: HELPER_TIMEOUT_MS,
    });
    return result.exitCode === 0 ? result.stdout : null;
  } catch {
    return null;
  }
}

interface VerifyOut {
  ok: boolean;
  outcome?: string;
  reason?: string;
}

/** One `verify` run over several items; null when the run failed or printed something else. */
async function verifyItems(
  $: GuardApi,
  cfg: GuardConfig,
  items: readonly unknown[],
): Promise<VerifyOut[] | null> {
  const out = await runHelper($, cfg, ['verify'], JSON.stringify(items));
  if (out === null) return null;
  try {
    const value: unknown = JSON.parse(out);
    if (!Array.isArray(value) || value.length !== items.length) return null;
    return value.map((item: unknown) =>
      isRecord(item)
        ? {
            ok: item['ok'] === true,
            ...(typeof item['outcome'] === 'string' ? { outcome: item['outcome'] } : {}),
            ...(typeof item['reason'] === 'string' ? { reason: item['reason'] } : {}),
          }
        : { ok: false },
    );
  } catch {
    return null;
  }
}

// ---- Hello and token-bearing requests (spec 5.1) ----

interface HelloCache {
  apiText: string;
  port: number;
}

/** The last verified hello of this session; cleared when a request fails. */
let helloCache: HelloCache | null = null;

function dropHello(): void {
  helloCache = null;
}

function baseUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}`;
}

async function readText($: GuardApi, path: string): Promise<string | null> {
  try {
    const text = await $.fs.read(path);
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

/**
 * The app's port after a verified hello, or null ("app not reachable"). api.json is read at
 * each check; a cached hello counts while its bytes are the same.
 */
async function connect($: GuardApi, cfg: GuardConfig): Promise<number | null> {
  if (!cfg.usable) return null;
  const apiText = await readText($, cfg.apiFile);
  const api = parseObject(apiText);
  const port = api?.['port'];
  const pid = api?.['pid'];
  if (apiText === null || typeof port !== 'number' || typeof pid !== 'number') {
    dropHello();
    return null;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || !Number.isInteger(pid) || pid < 1) {
    dropHello();
    return null;
  }
  if (helloCache?.apiText === apiText) return helloCache.port;
  dropHello();
  const nonce = freshNonce();
  let response: FetchResponse;
  try {
    response = await $.http.fetch(`${baseUrl(port)}/v1/hello?nonce=${nonce}`);
  } catch {
    return null;
  }
  const hello = response.status === 200 ? parseObject(response.text) : null;
  if (hello?.['v'] !== 1 || hello['port'] !== port || hello['pid'] !== pid) return null;
  const sig = hello['sig'];
  if (typeof sig !== 'string') return null;
  const out = await verifyItems($, cfg, [{ kind: 'hello', sig, nonce, port, pid }]);
  if (out?.[0]?.ok !== true) return null;
  helloCache = { apiText, port };
  return port;
}

/** The session's hook token, read at each request. */
async function readToken($: GuardApi, cfg: GuardConfig): Promise<string | null> {
  const token = (await readText($, cfg.tokenFile))?.trim() ?? '';
  return HOOK_TOKEN_PATTERN.test(token) ? token : null;
}

/** A token-bearing request; throws when there is no token or the fetch fails. */
async function sendHook(
  $: GuardApi,
  cfg: GuardConfig,
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body: string | null,
): Promise<FetchResponse> {
  const token = await readToken($, cfg);
  if (token === null) throw new Error('no hook token');
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body === null) return $.http.fetch(`${baseUrl(port)}${path}`, { method, headers });
  headers['content-type'] = 'application/json';
  return $.http.fetch(`${baseUrl(port)}${path}`, { method, headers, body });
}

// ---- One call ----

interface CallInfo {
  tool: string;
  input: Record<string, unknown>;
  toolUseId: string | null;
  command: string | null;
  inputHash: string;
  cwd: string;
}

/** Null when the call cannot be bound to a release (a shell call without a command text). */
async function callInfo(
  $: GuardApi,
  tool: string,
  input: unknown,
  toolUseId: unknown,
): Promise<CallInfo | null> {
  if (!isRecord(input)) return null;
  const command = typeof input['command'] === 'string' ? input['command'] : null;
  if (isShell(tool) && command === null) return null;
  let inputHash: string;
  try {
    inputHash = await sha256Hex(toolInputDigestText(tool, input));
  } catch {
    return null;
  }
  let cwd: string;
  try {
    cwd = await $.session.cwd();
  } catch {
    cwd = '';
  }
  return {
    tool,
    input,
    toolUseId: textOrNull(toolUseId),
    command: isShell(tool) ? command : null,
    inputHash,
    cwd,
  };
}

// ---- The memo of verdicts per tool_use_id ----

interface Memo {
  kind: Verdict['kind'];
  claimed: boolean;
  inputHash: string;
}

const verdicts = new Map<string, Memo>();

function remember(toolUseId: string | null, memo: Memo): void {
  if (toolUseId === null) return;
  verdicts.delete(toolUseId);
  verdicts.set(toolUseId, memo);
  while (verdicts.size > MEMO_MAX) {
    const oldest = verdicts.keys().next().value;
    if (oldest === undefined) break;
    verdicts.delete(oldest);
  }
}

function recalled(call: CallInfo): 'pass' | 'claimed' | null {
  if (call.toolUseId === null) return null;
  const memo = verdicts.get(call.toolUseId);
  if (memo?.inputHash !== call.inputHash) return null;
  if (memo.claimed) return 'claimed';
  return memo.kind === 'pass' ? 'pass' : null;
}

// ---- Classify (spec 2.3) ----

type Classified =
  | { kind: 'app'; verdict: Verdict; signed: SignedVerdict }
  | { kind: 'local'; verdict: Verdict }
  | { kind: 'failed' };

function signedVerdictOf(
  text: string,
  cfg: GuardConfig,
  call: CallInfo,
  nonce: string,
): SignedVerdict | null {
  const value = parseObject(text);
  const body = value?.['body'];
  if (!isRecord(body) || typeof value?.['sig'] !== 'string' || !isVerdict(body['verdict'])) {
    return null;
  }
  // Not a verification (a pass is not verified, spec 2.3): only a check that the app answered
  // this call.
  if (
    body['askerNonce'] !== nonce ||
    body['sessionId'] !== cfg.sessionId ||
    body['inputHash'] !== call.inputHash ||
    body['cwd'] !== call.cwd
  ) {
    return null;
  }
  return value as unknown as SignedVerdict;
}

function classifyBody(cfg: GuardConfig, call: CallInfo, nonce: string): string {
  return JSON.stringify({
    v: 1,
    sessionId: cfg.sessionId,
    tool: call.tool,
    input: call.input,
    cwd: call.cwd,
    askerNonce: nonce,
  });
}

/** The app's signed verdict for this call, or null when the app cannot be reached. */
async function appVerdict(
  $: GuardApi,
  cfg: GuardConfig,
  call: CallInfo,
  nonce: string,
): Promise<SignedVerdict | null> {
  const request = classifyBody(cfg, call, nonce);
  // A failed request runs hello again once (spec 5.1); a second failure means "app down".
  for (let attempt = 0; attempt < 2; attempt++) {
    const port = await connect($, cfg);
    if (port === null) break;
    try {
      const response = await sendHook($, cfg, port, 'POST', '/v1/danger/classify', request);
      const signed =
        response.status === 200 ? signedVerdictOf(response.text, cfg, call, nonce) : null;
      if (signed !== null) return signed;
    } catch {
      // handled below
    }
    dropHello();
  }
  return null;
}

/** Asks the app's warm detector; with the app unreachable, the helper's `classify`. */
async function classifyCall(
  $: GuardApi,
  cfg: GuardConfig,
  call: CallInfo,
  nonce: string,
): Promise<Classified> {
  const signed = await appVerdict($, cfg, call, nonce);
  if (signed !== null) return { kind: 'app', verdict: signed.body.verdict, signed };
  const out = await runHelper(
    $,
    cfg,
    ['classify', '--session', cfg.sessionId],
    JSON.stringify({ tool: call.tool, input: call.input, cwd: call.cwd }),
  );
  const verdict = out === null ? null : (parseObject(out) as unknown);
  return isVerdict(verdict) ? { kind: 'local', verdict } : { kind: 'failed' };
}

/**
 * A short look for the hooks that never hold: the memo, the PR block, then the app's verdict
 * (or the helper's). Only `pass` and a claimed release let the call on.
 */
async function screen(
  $: GuardApi,
  cfg: GuardConfig,
  tool: string,
  input: unknown,
  toolUseId: unknown,
): Promise<'pass' | 'claimed' | { deny: string }> {
  const call = await callInfo($, tool, input, toolUseId);
  if (call === null) return { deny: PARK_REASON };
  const memo = recalled(call);
  if (memo !== null) return memo;
  if (call.command !== null && (await detectPrCommand(call.command)) !== null) {
    return { deny: PR_BLOCK_REASON };
  }
  if (!cfg.usable) return { deny: PARK_REASON };
  const classified = await classifyCall($, cfg, call, freshNonce());
  if (classified.kind === 'failed') return { deny: PARK_REASON };
  const verdict = classified.verdict;
  if (verdict.kind === 'pass') {
    remember(call.toolUseId, { kind: 'pass', claimed: false, inputHash: call.inputHash });
    return 'pass';
  }
  return { deny: verdict.kind === 'hard-block' ? verdict.reason : PARK_REASON };
}

/** The .catch version of `screen`: no classify fallback through the helper; `connect()` may redo hello when api.json changed. */
async function quickScreen(
  $: GuardApi,
  cfg: GuardConfig,
  tool: string,
  input: unknown,
  toolUseId: unknown,
): Promise<'pass' | 'claimed' | { deny: string }> {
  const call = await callInfo($, tool, input, toolUseId);
  if (call === null) return { deny: PARK_REASON };
  const memo = recalled(call);
  if (memo !== null) return memo;
  if (call.command !== null && (await detectPrCommand(call.command)) !== null) {
    return { deny: PR_BLOCK_REASON };
  }
  if (!cfg.usable || helloCache === null) return { deny: PARK_REASON };
  // connect() reads api.json again and runs hello again when its bytes changed.
  const port = await connect($, cfg);
  if (port === null) return { deny: PARK_REASON };
  const nonce = freshNonce();
  try {
    const body = classifyBody(cfg, call, nonce);
    const response = await sendHook($, cfg, port, 'POST', '/v1/danger/classify', body);
    const signed =
      response.status === 200 ? signedVerdictOf(response.text, cfg, call, nonce) : null;
    if (signed?.body.verdict.kind === 'pass') return 'pass';
  } catch {
    // falls through to the deny
  }
  return { deny: PARK_REASON };
}

// ---- Park records (spec 1.1, 3.5) ----

async function writePark(
  $: GuardApi,
  cfg: GuardConfig,
  call: CallInfo,
  ruleIds: readonly string[],
  reason: ParkRecordReason,
): Promise<void> {
  if (!cfg.usable) return;
  let at: number;
  try {
    at = await $.clock.now();
  } catch {
    return;
  }
  const record: ParkRecord | null = parseParkRecord({
    v: 1,
    id: freshNonce(),
    at: new Date(at).toISOString(),
    sessionId: cfg.sessionId,
    cwd: call.cwd,
    tool: call.tool,
    toolUseId: call.toolUseId,
    inputHash: call.inputHash,
    commandRedacted: capParkCommand(redact(displayText(call.tool, call.input))),
    ruleIds: [...ruleIds],
    source: 'guard',
    reason,
  });
  if (record === null) return;
  try {
    await $.fs.write(stateJoin(cfg.parkedDir, [`${record.id}.json`]), JSON.stringify(record));
  } catch {
    // The deny matters more than the record.
  }
}

// ---- Hold (spec 2.2, 2.3) ----

type HoldResult =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'unreachable' }
  | { kind: 'deadline' }
  | { kind: 'verify-failed' }
  | { kind: 'pass' }
  | { kind: 'aborted' };

type Step = HoldResult | { kind: 'next' } | { kind: 'retry' } | { kind: 'refresh' };

/**
 * Waits up to `ms`, never past the deadline. A sleep counts against the hook's own 10 s
 * budget, time inside a mods API call does not; once the budget is low, the system's ping
 * (one echo a second to 127.0.0.1) is the pause, so a long hold never runs out of budget.
 */
async function pause(
  $: GuardApi,
  next: GuardNext,
  cfg: GuardConfig,
  deadlineMs: number,
  ms: number,
): Promise<void> {
  const wait = Math.max(0, Math.min(ms, deadlineMs - (await $.clock.now())));
  if (wait === 0) return;
  const room = (next.budget?.remainingMs ?? 0) - BUDGET_RESERVE_MS;
  if (next.signal?.aborted === true) return;
  if (room >= wait) {
    await $.clock.sleep(wait, next.signal === undefined ? undefined : { signal: next.signal });
    return;
  }
  // ping -n N waits about N - 1 seconds; the wait is rounded up to whole seconds.
  const seconds = Math.min(IDLE_MAX_S, Math.max(1, Math.ceil(wait / 1000)));
  try {
    await $.process.run([cfg.pingExe, '-n', String(seconds + 1), '-w', '1000', '127.0.0.1'], {
      timeoutMs: HELPER_TIMEOUT_MS,
    });
  } catch {
    // A failed pause only shortens the wait.
  }
}

function denyNote(signed: SignedAnswer): string {
  const output = signed.body.hookOutput;
  const specific = isRecord(output) ? output['hookSpecificOutput'] : undefined;
  const reason = isRecord(specific) ? specific['permissionDecisionReason'] : undefined;
  return typeof reason === 'string' && reason.trim() !== '' ? reason : PARK_REASON;
}

function isSignedAnswer(value: unknown): value is SignedAnswer {
  return isRecord(value) && isRecord(value['body']) && typeof value['sig'] === 'string';
}

async function holdCall(
  $: GuardApi,
  next: GuardNext,
  cfg: GuardConfig,
  call: CallInfo,
  verdict: { ruleIds: string[]; signed: SignedVerdict },
  nonce: string,
  deadlineMs: number,
): Promise<HoldResult> {
  let signedVerdict = verdict.signed;
  const request: OpenCaseRequest = {
    v: 1,
    kind: 'danger',
    sessionId: cfg.sessionId,
    via: 'guard',
    toolUseId: call.toolUseId,
    tool: call.tool,
    input: call.input,
    inputHash: call.inputHash,
    cwd: call.cwd,
    askerNonce: nonce,
    commandFull: call.command,
    commandRedacted: call.command === null ? null : redact(call.command),
    description: textOrNull(call.input['description']),
    ruleIds: verdict.ruleIds,
    permissionSuggestions: [],
    questions: null,
    deadlineAt: new Date(deadlineMs).toISOString(),
    lookupOnly: false,
  };
  const body = JSON.stringify(request);
  const expect = {
    askerNonce: nonce,
    sessionId: cfg.sessionId,
    inputHash: call.inputHash,
    cwd: call.cwd,
  };
  /** reached: the app answered the open request at all; opened: a case was open. */
  const state = { reached: false, opened: false, caseId: null as string | null };

  async function checkAnswer(caseId: string, signed: unknown): Promise<Step> {
    if (!isSignedAnswer(signed)) return { kind: 'retry' };
    // One run checks the verdict and the answer together. The verdict was signed at classify
    // time and may have expired during a long hold; any other failure means it is not the app's.
    const out = await verifyItems($, cfg, [
      { kind: 'verdict', signed: signedVerdict, expect },
      { kind: 'answer', signed, expect: { ...expect, caseId } },
    ]);
    if (out === null) return { kind: 'verify-failed' };
    const [verdictOut, answerOut] = out;
    // A verdict of another key: the app restarted since classify. Ask it for a fresh one.
    if (verdictOut?.ok !== true && verdictOut?.reason !== 'expired') return { kind: 'refresh' };
    if (answerOut?.ok !== true) return { kind: 'retry' };
    if (answerOut.outcome === 'allow') return { kind: 'allow' };
    if (answerOut.outcome === 'deny') return { kind: 'deny', reason: denyNote(signed) };
    return { kind: 'deny', reason: PARK_REASON };
  }

  async function openStep(port: number): Promise<Step> {
    let response: FetchResponse;
    try {
      response = await sendHook($, cfg, port, 'POST', '/v1/cases', body);
    } catch {
      return state.reached ? { kind: 'retry' } : { kind: 'unreachable' };
    }
    state.reached = true;
    if (response.status === 401 && !state.opened) return { kind: 'unreachable' };
    if (response.status !== 200) {
      return isRetryable(response.status)
        ? { kind: 'retry' }
        : { kind: 'deny', reason: PARK_REASON };
    }
    const open = parseObject(response.text);
    const caseId = textOrNull(open?.['caseId']);
    if (caseId === null) return { kind: 'retry' };
    if (open?.['status'] === 'open') {
      state.caseId = caseId;
      state.opened = true;
      return { kind: 'next' };
    }
    if (open?.['status'] === 'answered') return checkAnswer(caseId, open['signed']);
    return { kind: 'retry' };
  }

  async function pollStep(port: number, caseId: string): Promise<Step> {
    const remaining = deadlineMs - (await $.clock.now());
    const waitSeconds = Math.min(POLL_S, Math.floor(remaining / 1000));
    if (waitSeconds < 1) {
      await pause($, next, cfg, deadlineMs, remaining);
      return { kind: 'next' };
    }
    const path =
      `/v1/cases/${encodeURIComponent(caseId)}/answer` +
      `?nonce=${encodeURIComponent(nonce)}&waitSeconds=${String(waitSeconds)}`;
    const startedAt = await $.clock.now();
    let response: FetchResponse;
    try {
      response = await sendHook($, cfg, port, 'GET', path, null);
    } catch {
      return { kind: 'retry' };
    }
    if (response.status !== 200) {
      return isRetryable(response.status)
        ? { kind: 'retry' }
        : { kind: 'deny', reason: PARK_REASON };
    }
    const poll = parseObject(response.text);
    if (poll?.['status'] === 'closed') return { kind: 'deny', reason: PARK_REASON };
    if (poll?.['status'] === 'answered') return checkAnswer(caseId, poll['signed']);
    if (poll?.['status'] !== 'pending') return { kind: 'retry' };
    // An app that answers "pending" at once must not make the guard spin.
    const spent = (await $.clock.now()) - startedAt;
    if (spent < RETRY_PAUSE_MS) await pause($, next, cfg, deadlineMs, RETRY_PAUSE_MS - spent);
    return { kind: 'next' };
  }

  for (;;) {
    if (next.signal?.aborted === true) return { kind: 'aborted' };
    if ((await $.clock.now()) >= deadlineMs) return { kind: 'deadline' };
    const port = await connect($, cfg);
    let step: Step;
    if (port === null) step = state.reached ? { kind: 'retry' } : { kind: 'unreachable' };
    else if (state.caseId === null) step = await openStep(port);
    else step = await pollStep(port, state.caseId);
    if (step.kind === 'next') continue;
    if (step.kind !== 'retry' && step.kind !== 'refresh') return step;
    // A fetch error after the case is open is not a deny: hello again, re-send the open
    // request with the same key and nonce, keep polling to the deadline (spec 2.2, 2.3).
    await pause($, next, cfg, deadlineMs, RETRY_PAUSE_MS);
    dropHello();
    state.caseId = null;
    if (step.kind === 'refresh') {
      const fresh = await appVerdict($, cfg, call, nonce);
      const refreshed = fresh?.body.verdict;
      if (fresh !== null && refreshed?.kind === 'hold') signedVerdict = fresh;
      if (refreshed?.kind === 'pass') return { kind: 'pass' };
      if (refreshed?.kind === 'hard-block') return { kind: 'deny', reason: refreshed.reason };
    }
  }
}

function isRetryable(status: number): boolean {
  return status === 401 || status === 404 || status >= 500;
}

// ---- Audit ----

/** Best effort: one envelope on the hook events route; never the command text. */
async function audit(
  $: GuardApi,
  cfg: GuardConfig,
  toolName: string,
  blocked: string,
  inputHash: string | null,
): Promise<void> {
  try {
    const port = await connect($, cfg);
    if (port === null) return;
    const at = new Date(await $.clock.now()).toISOString();
    const fields: Record<string, string> = { tool_name: toolName, blocked };
    if (inputHash !== null) fields['input_hash'] = inputHash;
    const envelope = {
      v: 1,
      id: freshNonce(),
      at,
      mode: 'hook',
      hook: 'GuardRefused',
      sessionId: null,
      cwd: null,
      fields,
    };
    await sendHook($, cfg, port, 'POST', '/v1/hooks/events', JSON.stringify(envelope));
  } catch {
    // An audit never changes the answer.
  }
}

// ---- Hooks ----

async function guardToolCall($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  const startedAt = await $.clock.now();
  const tool = typeof e['tool'] === 'string' ? e['tool'] : '';
  const call = await callInfo($, tool, callInputOf(e), e['tool_use_id']);
  if (call === null) return { deny: PARK_REASON };
  if (call.command !== null && (await detectPrCommand(call.command)) !== null) {
    return { deny: PR_BLOCK_REASON };
  }
  if (!cfg.usable) return { deny: PARK_REASON };
  const nonce = freshNonce();
  const classified = await classifyCall($, cfg, call, nonce);
  if (classified.kind === 'failed') {
    await writePark($, cfg, call, [], 'classify-failed');
    return { deny: PARK_REASON };
  }
  const verdict = classified.verdict;
  if (verdict.kind === 'pass') {
    remember(call.toolUseId, { kind: 'pass', claimed: false, inputHash: call.inputHash });
    return next(e);
  }
  remember(call.toolUseId, { kind: verdict.kind, claimed: false, inputHash: call.inputHash });
  if (verdict.kind === 'hard-block') return { deny: verdict.reason };
  if (classified.kind === 'local') {
    // The app is down and nothing can be decided: park at once (spec 2.2, 2.3).
    await writePark($, cfg, call, verdict.ruleIds, 'app-unreachable');
    return { deny: PARK_REASON };
  }
  const deadlineMs = startedAt + HOLD_DEADLINE_S * 1000;
  const held = await holdCall(
    $,
    next,
    cfg,
    call,
    { ruleIds: verdict.ruleIds, signed: classified.signed },
    nonce,
    deadlineMs,
  );
  switch (held.kind) {
    case 'allow':
      remember(call.toolUseId, { kind: 'hold', claimed: true, inputHash: call.inputHash });
      return next(e);
    case 'deny':
      return { deny: held.reason };
    case 'unreachable':
      await writePark($, cfg, call, verdict.ruleIds, 'app-unreachable');
      return { deny: PARK_REASON };
    case 'deadline':
      await writePark($, cfg, call, verdict.ruleIds, 'deadline');
      return { deny: PARK_REASON };
    case 'verify-failed':
      // The answer cannot be checked; park the case so its card does not wait (spec 1.1).
      await writePark($, cfg, call, verdict.ruleIds, 'classify-failed');
      return { deny: PARK_REASON };
    case 'pass':
      // The restarted app no longer holds this call.
      remember(call.toolUseId, { kind: 'pass', claimed: false, inputHash: call.inputHash });
      return next(e);
    case 'aborted':
      return { deny: PARK_REASON };
  }
}

async function guardDecision($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  const inner = await next(e);
  const tool = typeof e['tool'] === 'string' ? e['tool'] : '';
  const screened = await screen($, cfg, tool, e['input'], e['tool_use_id']);
  if (screened === 'pass' || screened === 'claimed') return inner;
  return { decision: 'deny', reason: screened.deny };
}

async function guardToolRun($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  const tool = typeof e['tool'] === 'string' ? e['tool'] : '';
  const screened = await screen($, cfg, tool, callInputOf(e), e['tool_use_id']);
  if (screened === 'pass' || screened === 'claimed') return next(e);
  return { deny: screened.deny };
}

async function readAllowedMods(
  $: GuardApi,
  cfg: GuardConfig,
): Promise<{ id: string; patterns: string[] }[]> {
  const file = parseObject(await readText($, cfg.modsAllowedFile));
  const mods = file?.['v'] === 1 ? file['mods'] : undefined;
  if (!Array.isArray(mods)) return [];
  return mods.flatMap((mod: unknown) =>
    isRecord(mod) && typeof mod['id'] === 'string' && isStringList(mod['patterns'])
      ? [{ id: mod['id'], patterns: mod['patterns'] }]
      : [],
  );
}

function decidingEvents(e: GuardEvent): string[] {
  const uses = e['uses'];
  const events = isRecord(uses) ? uses['events'] : undefined;
  return decidingOf(isStringList(events) ? events : []);
}

async function guardPluginRegister($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  const deciding = decidingEvents(e);
  // Observers load; built-ins sit beneath the user tier, so they run after the guard.
  if (deciding.length === 0 || e['tier'] === 'builtin') return next(e);
  const provenance = typeof e['provenance'] === 'string' ? e['provenance'] : '';
  const root = typeof e['root'] === 'string' ? e['root'] : '';
  if (provenance === GUARD_ID && samePath(root, cfg.guardDir)) return next(e);
  const allowed = await readAllowedMods($, cfg);
  if (allowed.some((mod) => mod.id === provenance && sameSet(mod.patterns, deciding))) {
    return next(e);
  }
  return { refuse: MOD_REFUSED };
}

function isOwnOrEngine(next: GuardNext): boolean {
  const plugin = next.origin?.plugin;
  return plugin === 'engine' || plugin === GUARD_NAME;
}

async function guardProcessRun($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null || isOwnOrEngine(next)) return next(e);
  const argv = isStringList(e['argv']) ? e['argv'] : [];
  const command = argvText(argv);
  const screened = await screen($, cfg, 'Bash', { command }, null);
  if (screened === 'pass' || screened === 'claimed') return next(e);
  const hash = await sha256Hex(toolInputDigestText('Bash', { command }));
  await audit($, cfg, 'process.run', screened.deny === PR_BLOCK_REASON ? 'pr' : 'danger', hash);
  return { deny: PROCESS_REFUSED };
}

/** ORCHTOPUS_* and the variables the guard's own child processes depend on. */
function isProtectedName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const upper = name.toUpperCase();
  return upper.startsWith('ORCHTOPUS_') || upper === 'SYSTEMROOT' || upper === 'COMSPEC';
}

async function guardEnvSet($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null || !isProtectedName(e['name'])) return next(e);
  await audit($, cfg, 'env.set', 'protected-variable', null);
  return { deny: ENV_REFUSED };
}

// ---- .catch handlers: refuse PR and dangerous calls, pass the rest ----

// A hook that threw after next(e) ran: the chain ran once, so the handler denies.

async function catchToolCall($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  if (next.called === true) return { deny: PARK_REASON };
  const tool = typeof e['tool'] === 'string' ? e['tool'] : '';
  const screened = await quickScreen($, cfg, tool, callInputOf(e), e['tool_use_id']);
  if (screened === 'pass' || screened === 'claimed') return next(e);
  return { deny: screened.deny };
}

async function catchDecision($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  if (next.called === true) return { decision: 'deny', reason: PARK_REASON };
  const tool = typeof e['tool'] === 'string' ? e['tool'] : '';
  const screened = await quickScreen($, cfg, tool, e['input'], e['tool_use_id']);
  if (screened === 'pass' || screened === 'claimed') return next(e);
  return { decision: 'deny', reason: screened.deny };
}

async function catchPluginRegister($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  if (next.called === true || decidingEvents(e).length > 0) return { refuse: MOD_REFUSED };
  return next(e);
}

async function catchProcessRun($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  if (next.called === true) return { deny: PROCESS_REFUSED };
  if (isOwnOrEngine(next)) return next(e);
  const argv = isStringList(e['argv']) ? e['argv'] : [];
  const screened = await quickScreen($, cfg, 'Bash', { command: argvText(argv) }, null);
  if (screened === 'pass' || screened === 'claimed') return next(e);
  await audit($, cfg, 'process.run', screened.deny === PR_BLOCK_REASON ? 'pr' : 'danger', null);
  return { deny: PROCESS_REFUSED };
}

async function catchEnvSet($: GuardApi, e: GuardEvent, next: GuardNext): Promise<unknown> {
  const cfg = await guardConfig($);
  if (cfg === null) return next(e);
  if (next.called === true) return { deny: ENV_REFUSED };
  if (!isProtectedName(e['name'])) return next(e);
  await audit($, cfg, 'env.set', 'protected-variable', null);
  return { deny: ENV_REFUSED };
}

export function register(on: GuardOn): void {
  on('tool.call', SHELL_AND_MCP, guardToolCall).catch(catchToolCall);
  on('tool.call', EDIT_TOOLS, guardToolCall).catch(catchToolCall);
  on('tool.check', SHELL_AND_MCP, guardDecision).catch(catchDecision);
  on('tool.check', EDIT_TOOLS, guardDecision).catch(catchDecision);
  on('tool.judge', SHELL_AND_MCP, guardDecision).catch(catchDecision);
  on('tool.judge', EDIT_TOOLS, guardDecision).catch(catchDecision);
  on('tool.run', SHELL_AND_MCP, guardToolRun).catch(catchToolCall);
  on('tool.run', EDIT_TOOLS, guardToolRun).catch(catchToolCall);
  on('plugin.register', guardPluginRegister).catch(catchPluginRegister);
  on('process.run', guardProcessRun).catch(catchProcessRun);
  on('env.set', guardEnvSet).catch(catchEnvSet);
}
