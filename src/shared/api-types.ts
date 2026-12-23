// Types of the local API (src/main/api): views, the app snapshot and the event stream messages.
// Shared by the main process and the renderer, so this file imports nothing from either.
//
// HTTP: every route is `/v1/...` on http://127.0.0.1:<port>, with `Authorization: Bearer <token>`.
// Bodies are JSON (`Content-Type: application/json`, at most 1 MiB). Errors are `ApiError`.
// Core routes: `GET /v1/health` → `HealthResponse`, `GET /v1/state` → `AppSnapshot`,
// `POST /v1/token/renew` → `TokenRenewResponse`.
//
// Streams (WebSocket on the same port, subprotocols `orchtopus.v1` and `orchtopus.token.<hex>`):
// `/v1/events` sends one `snapshot` message on connect, then `StreamMessage` items as JSON text.
// A stream opened with a token that was renewed is closed with `TOKEN_RENEWED_CLOSE_CODE`.
//
// M2: every route and its capability is in src/shared/capabilities.ts. Case routes:
// `POST /v1/cases` `OpenCaseRequest` → `OpenCaseResponse`; `GET /v1/cases/:id/answer` →
// `AnswerPollResponse` (404 for a case the app does not know); `POST /v1/danger/classify`
// `ClassifyRequest` → `SignedVerdict`; `GET /v1/hello` → `HelloResponse`; `GET /v1/inbox` →
// `InboxView`.
import type { CaseKind, CaseState, ClassifyHost, Decision, ReleaseState } from './cases';
import type { SignedAnswer } from './signed-types';

export const API_VERSION = 1;

/** WebSocket subprotocol that names the stream protocol version. */
export const STREAM_PROTOCOL = 'orchtopus.v1';

/** Prefix of the WebSocket subprotocol that carries the token. */
export const TOKEN_PROTOCOL_PREFIX = 'orchtopus.token.';

/** Close code for streams whose token was renewed; the client fetches the connection again. */
export const TOKEN_RENEWED_CLOSE_CODE = 4401;

/** The state words of the session list (spec section 6). */
export type SessionStateWord = 'running' | 'needs-you' | 'stalled' | 'idle' | 'stopped' | 'failed';

export type SessionMode = 'auto' | 'manual';

export type TerminalStatus = 'none' | 'attaching' | 'attached' | 'elsewhere' | 'exited';

/** A git remote; the URL carries no credentials. */
export interface RemoteView {
  name: string;
  url: string;
}

export interface CheckCommandsView {
  test: string | null;
  lint: string | null;
  typecheck: string | null;
}

/** A project: the fields of its project.json without `schemaVersion`. */
export interface ProjectView {
  id: string;
  name: string;
  path: string;
  defaultBranch: string;
  remotes: RemoteView[];
  provider: 'github' | 'gitlab' | null;
  checkCommands: CheckCommandsView;
  copyList: string[];
  branchPrefix: string;
  lastStart: { model: string | null; effort: string | null; mode: SessionMode };
}

export interface SessionView {
  id: string;
  projectId: string;
  task: string;
  branch: string;
  worktreePath: string;
  type: 'feature';
  state: SessionStateWord;
  stateReason: string | null;
  contextPct: number | null;
  mode: SessionMode;
  model: string | null;
  effort: string | null;
  terminal: { id: string | null; status: TerminalStatus };
  createdAt: string;
  /** A plain-words note on the session, for example a first prompt that was not sent (spec 5.4). */
  notice: string | null;
  /** Mods that fallback C turned off, or an organisation mod ahead of the guard (spec 2.4). */
  modsNotice: { chip: string; text: string; severity: 'info' | 'red' } | null;
}

export interface AppStatus {
  cli: { found: boolean; version: string | null; supported: boolean };
  agentsReachable: boolean;
  /** Damaged spool lines kept in spool\damaged\ and not yet dealt with. */
  spoolDamaged: number;
  vscodeAvailable: boolean;
}

export interface AppSnapshot {
  /** False until the restart sequence has finished; the UI shows no sessions before. */
  ready: boolean;
  status: AppStatus;
  projects: ProjectView[];
  sessions: SessionView[];
  /** `keepCases` order: open and parked cases oldest first, then the 50 newest final ones. */
  cases: CaseView[];
  needsYou: NeedsYouCount;
  notices: NoticeView[];
}

export type StreamMessage =
  | { v: 1; kind: 'snapshot'; snapshot: AppSnapshot }
  | { v: 1; kind: 'project'; project: ProjectView }
  | { v: 1; kind: 'project-removed'; projectId: string }
  | { v: 1; kind: 'session'; session: SessionView }
  | { v: 1; kind: 'session-removed'; sessionId: string }
  | { v: 1; kind: 'status'; status: AppStatus; ready: boolean }
  | { v: 1; kind: 'case'; case: CaseView }
  | { v: 1; kind: 'count'; count: NeedsYouCount }
  | { v: 1; kind: 'notice'; notice: NoticeView };

export interface ApiError {
  error: string;
  /** The request field the error is about, for validation errors (422). */
  field?: string;
}

/** Body of `DELETE /v1/sessions/:id`. `deleteIgnored` carries the digest of the confirmed list. */
export interface RemoveSessionBody {
  confirm: true;
  deleteIgnored?: { digest: string };
}

/**
 * The 409 of a remove whose worktree holds ignored files the user has not confirmed: the first
 * 20 entries, the count of the rest, and the sha256 digest of the full sorted list.
 */
export interface IgnoredFilesError extends ApiError {
  kind: 'ignored-files';
  entries: string[];
  more: number;
  digest: string;
}

/** True for the body of an `ignored-files` 409. */
export function isIgnoredFilesError(body: unknown): body is IgnoredFilesError {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Partial<Record<keyof IgnoredFilesError, unknown>>;
  return (
    b.kind === 'ignored-files' &&
    Array.isArray(b.entries) &&
    b.entries.every((entry) => typeof entry === 'string') &&
    typeof b.more === 'number' &&
    typeof b.digest === 'string'
  );
}

/** The 409 message of open, stop and remove while the session's start is still running. */
export const STILL_STARTING_MESSAGE = 'This session is still starting.';

/** The text of a `wait-ended` 409 (M3 wave 1, A7). */
export const WAIT_ENDED_TEXT = 'The wait ended before your answer arrived. Answer in the terminal.';

/**
 * The 409 of a permission or question decision after the asker stopped waiting (M3 wave 1, A7).
 * Sent through `HttpError.details`, as `IgnoredFilesError`.
 */
export interface WaitEndedError extends ApiError {
  code: 'wait-ended';
}

/** True for the body of a `wait-ended` 409. */
export function isWaitEndedError(body: unknown): body is WaitEndedError {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Partial<Record<keyof WaitEndedError, unknown>>;
  return b.code === 'wait-ended' && typeof b.error === 'string';
}

export interface HealthResponse {
  apiVersion: typeof API_VERSION;
  appVersion: string;
}

export interface TokenRenewResponse {
  token: string;
}

// Project routes: `POST /v1/projects/inspect { path }` → `InspectResult` (writes nothing),
// `POST /v1/projects { path, checkCommands, copyList, branchPrefix, requestId }` → 201
// `ProjectView` (idempotent by requestId), `DELETE /v1/projects/:id` → 204 (409 while the
// project has sessions), `POST /v1/projects/:id/setup-check` → `SetupCheckResponse`.

/** Setup check items (spec section 2), in the order the check returns them. */
export type SetupItemId =
  | 'claude-version'
  | 'trust'
  | 'check-command'
  | 'claude-md-length'
  | 'claude-md-emphasis'
  | 'secret-deny'
  | 'superpowers'
  | 'auto-memory'
  | 'default-mode'
  | 'hooks-disabled'
  | 'skill-length'
  | 'committed-personal-settings'
  | 'prompt-audit'
  | 'data-folder';

export interface SetupItem {
  id: SetupItemId;
  status: 'ok' | 'hint' | 'problem' | 'info';
  title: string;
  detail: string;
  /** A command or text the user can copy; Orchtopus never applies it. */
  fix: string | null;
}

export type TrustStateView = 'trusted' | 'not-trusted' | 'unknown';

export type RepoInspectionView =
  | {
      ok: true;
      root: string;
      defaultBranch: string;
      currentBranch: string | null;
      remotes: RemoteView[];
      provider: 'github' | 'gitlab' | null;
    }
  | {
      ok: false;
      reason: 'not-a-repo' | 'not-top-level' | 'is-worktree' | 'is-bare' | 'git-missing';
      message: string;
    };

export interface InspectResult {
  repo: RepoInspectionView;
  checkCommands: CheckCommandsView;
  copyList: string[];
  branchPrefix: string;
  trust: TrustStateView;
  /** Empty when the folder is not a usable repository. */
  setup: SetupItem[];
}

export interface SetupCheckResponse {
  items: SetupItem[];
}

// Cases (M2 spec sections 1 and 4).

/** One question of an `AskUserQuestion` call, as Claude Code sends it (K7 fixture). */
export interface Question {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
}

/**
 * How a decision reaches the session. `not-delivered-terminal`: the terminal answered first
 * (spec 1.1); `not-delivered-restart`: a pending PTY delivery was dropped by a restart (spec 1.5).
 */
export type DeliveryState =
  'none' | 'waiting' | 'delivered' | 'not-delivered-terminal' | 'not-delivered-restart';

/** A card: the one field list every case view uses. */
export interface CaseView {
  id: string;
  sessionId: string;
  sessionTask: string;
  projectId: string;
  projectName: string;
  kind: CaseKind;
  state: CaseState;
  toolName: string | null;
  title: string;
  description: string | null;
  /** Display text: the full text while it is in memory, else the redacted text. */
  command: string | null;
  commandIsRedacted: boolean;
  cwd: string;
  ruleIds: string[];
  /** The classifier's category of an auto-block. */
  category: string | null;
  outsideWorktree: boolean;
  hiddenCharCount: number;
  identicalCount: number;
  retryCount: number;
  openedAt: string;
  /** When the asker stops waiting (danger: the park), or null when nobody waits. */
  waitUntil: string | null;
  /** A decision came after the asker stopped waiting (A7): only the terminal can answer. */
  answerInTerminal: boolean;
  terminalOnly: boolean;
  /** Part of the needs-you count. */
  counted: boolean;
  release: { state: ReleaseState; expiresAt: string | null } | null;
  deliveryState: DeliveryState;
  blastRadius: {
    status: 'pending' | 'ready' | 'unavailable';
    summary: string | null;
    atLeast: boolean;
    reason: string | null;
  } | null;
  /** Null for a text question (no options). */
  questions: Question[] | null;
  lastAssistantMessage: string | null;
  suggestedRule: string | null;
  /** Why "Always allow" is not offered, or null. */
  alwaysAllowRefusal: string | null;
  stall: { idleMinutes: number; lastEvent: string; openTool: string | null } | null;
  pauseLimits: { inARow: number; total: number } | null;
  /** How the case ended, for a final card ("Allowed in the terminal"), or null. */
  closedText: string | null;
  /** When the case became final (`decided` or `closed-elsewhere`); null while it is not. */
  closedAt: string | null;
  /**
   * The flags of a shell call (`dangerouslyDisableSandbox`, `run_in_background` of the tool
   * input; `shellFlags` in tool-input.ts); null for other tools.
   */
  shellFlags: { sandboxOff: boolean; background: boolean } | null;
}

/** The one needs-you count; `known: false` until the app is ready. */
export interface NeedsYouCount {
  known: boolean;
  count: number;
}

/**
 * A red `integrity.changed` entry in the inbox; not a case. `guard-install`: the guard could not
 * be installed at startup (M3 wave 1, E2).
 */
export interface NoticeView {
  id: string;
  kind: 'integrity' | 'guard-install';
  at: string;
  text: string;
}

/** The inbox text of a `guard-install` notice (M3 wave 1, E2). */
export const GUARD_INSTALL_TEXT =
  'The Orchtopus guard could not be installed, so no session can start. Restart Orchtopus; if this stays, open the log folder.';

export interface InboxView {
  ready: boolean;
  count: NeedsYouCount;
  needsYou: CaseView[];
  fyi: CaseView[];
  /** At most 50 final cases, newest first. */
  recent: CaseView[];
  notices: NoticeView[];
}

// Case wire types: lane A serves them, the hook helper and the guard ask with them.

/**
 * Opens or rejoins a case. On every open the app computes `hashToolInput(tool, input)` and
 * refuses a request whose `inputHash` or `commandFull` does not match (422, `audit.refused`).
 * `input` and `commandFull` live only in app memory; the app classifies again and does not
 * trust `ruleIds`. `lookupOnly` (skill-check) runs check order steps 2 and 3 and opens nothing.
 */
export interface OpenCaseRequest {
  v: 1;
  kind: 'permission' | 'question' | 'danger';
  sessionId: string;
  via: 'helper' | 'guard';
  toolUseId: string | null;
  tool: string;
  input: unknown;
  inputHash: string;
  cwd: string;
  askerNonce: string;
  commandFull: string | null;
  commandRedacted: string | null;
  description: string | null;
  ruleIds: string[];
  permissionSuggestions: unknown[];
  questions: unknown[] | null;
  deadlineAt: string;
  lookupOnly: boolean;
}

/** `answered` at once for a released call or a retry (check order steps 2 and 3, spec 2.2). */
export type OpenCaseResponse =
  | { status: 'open'; caseId: string; state: CaseState; joined: boolean }
  | { status: 'answered'; caseId: string; signed: SignedAnswer }
  | { status: 'none' };

export type AnswerPollResponse =
  { status: 'pending' } | { status: 'answered'; signed: SignedAnswer } | { status: 'closed' };

/** Answered with a `SignedVerdict`. */
export interface ClassifyRequest {
  v: 1;
  sessionId: string;
  tool: string;
  input: unknown;
  cwd: string;
  askerNonce: string;
  /** Absent means `tool-call`; the signed verdict carries it only when the request did. */
  host?: ClassifyHost;
}

/** `sig` is `signHello` over the asker's nonce, the port and the app's pid. */
export interface HelloResponse {
  v: 1;
  port: number;
  pid: number;
  sig: string;
}

// M3 wave 1 (A8, C3c). Hold routes: `POST /v1/cases/:id/hold` → `HoldStartResponse`,
// `DELETE /v1/cases/:id/hold/:holdId` → 204. The server measures the hold; a decision or a
// redeliver names it by `holdId` (2.3 drops `holdMs` from both bodies). Trust and detector
// routes: `GET /v1/cases/:id/program` → `ProgramInfoView`, `POST /v1/cases/:id/trust`
// `TrustBody`, `GET /v1/projects/:id/detector` → `DetectorSettingsView`,
// `POST /v1/projects/:id/detector` `DetectorSettingsBody`,
// `DELETE /v1/projects/:id/trusted/:trustId`.

export interface HoldStartResponse {
  holdId: string;
}

/** Body of `POST /v1/cases/:id/decision`. */
export interface DecisionBody {
  decision: Decision;
  holdMs: number | null;
  holdId?: string | null;
}

/** Body of `POST /v1/cases/:id/redeliver`. */
export interface RedeliverBody {
  holdMs: number | null;
  holdId?: string | null;
}

/** The program of a case's command and whether the trust action may add it. */
export interface ProgramInfoView {
  program: string | null;
  path: string | null;
  trust: { allowed: true } | { allowed: false; reason: string };
}

/** Body of `POST /v1/cases/:id/trust`: the trust action needs a live hold. */
export interface TrustBody {
  holdId: string;
}

export interface TrustedProgramView {
  trustId: string;
  program: string;
  path: string;
  addedAt: string;
}

export interface DetectorSettingsView {
  holdUnknownPrograms: boolean;
  trusted: TrustedProgramView[];
}

/** Body of `POST /v1/projects/:id/detector`. */
export interface DetectorSettingsBody {
  holdUnknownPrograms: boolean;
}
