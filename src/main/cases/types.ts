// The types of the case service and its parts (Tasks 5a, 5b, 5c). A file of its own, so the
// PTY delivery (5b) and the rule store (5c) never import case-service.ts.
import type {
  AnswerPollResponse,
  CaseView,
  InboxView,
  NeedsYouCount,
  OpenCaseRequest,
  OpenCaseResponse,
  StreamMessage,
} from '../../shared/api-types';
import type {
  CaseKind,
  CaseSignalKind,
  ClassifyInput,
  Decision,
  Verdict,
} from '../../shared/cases';
import type { AuditEntry, CaseFacts, EventPayloads, EventType } from '../../shared/events';
import type { ParkRecord } from '../../shared/park-record';
import type { SignedAnswer } from '../../shared/signed-types';
import type { Caller } from '../api/router';
import type { BlastResult } from '../danger/blast';
import type { Store } from '../store/event-log';
import type { RuleRow } from '../store/projections';
import type { DecisionKeys } from './decision-keys';
import type { HookAnswer } from './hook-output';

/**
 * A signal that can end a case without a decision (spec 4.2). Without `toolUseId` and
 * `inputHash` it is about every case of the session (`next-turn`, `turn-stopped`,
 * `session-gone`, `idle-without-stop`).
 */
export interface CaseSignal {
  origin: 'app' | 'hook';
  sessionId: string;
  kind: CaseSignalKind;
  /** The call it is about: the case with this `tool_use_id`. */
  toolUseId?: string;
  /**
   * `PostToolUse` only: an open case with `toolUseId: null` (a `PermissionRequest` case, K7)
   * matches by input hash and cwd instead.
   */
  inputHash?: string;
  cwd?: string;
  /** M3 wave 1 (A9): how the terminal answered, when the observation shows it. */
  direction?: 'allowed' | 'not-allowed';
}

/** What a case change listener learns besides the view. Task 0 passes `{ live: false }`. */
export interface CaseChangeMeta {
  live: boolean;
}

/**
 * What closing a removed session's cases left to do (M3 wave 1, A2). `closeForRemoval` runs
 * inside the caller's `store.transaction` and only appends; `settle` runs the side effects once
 * the transaction committed.
 */
export interface RemovalEffects {
  settle(): void;
}

/** An open stalled case found at restart (M3 wave 1). */
export interface StalledOpen {
  sessionId: string;
  caseId: string;
  lastEventAt: number;
}

/**
 * The cases of one session (M3 wave 1, A4). `counted`: open or parked cases with `counted` true,
 * without `auto-paused` and `stalled`; `stalled`: an open `stalled` case exists.
 */
export interface SessionCases {
  counted: number;
  stalled: boolean;
}

/** The full tool call of a case, from app memory only (never logged). */
export interface CaseCall {
  sessionId: string;
  tool: string;
  input: unknown;
  cwd: string;
}

/** Types a PTY turn into a session when it is safe (spec 1.5); built in Task 5b. */
export interface PtyDelivery {
  /** Queues a turn; while one is pending for the case, another enqueue changes nothing. */
  enqueue(caseId: string, sessionId: string, text: string): void;
  /**
   * Types what may be typed now; the case service's `sweep` calls it. Returns the case ids of
   * typed turns that were not confirmed within the confirm window (dropped, not delivered).
   */
  tick(): string[];
  /**
   * Every `UserPromptSubmit` of the session goes here (Task 5c, through `confirmDelivery`): a
   * prompt not typed by Orchtopus clears the prompt line. Returns the case id whose typed text
   * has this hash (that delivery is done), or null.
   */
  onPromptSubmitted(sessionId: string, promptSha256: string): string | null;
  /** True when Orchtopus typed the prompt with this hash (it never ends a deny window). */
  isOwnPrompt(sessionId: string, promptSha256: string): boolean;
  /**
   * Forgets the pending turn of a case (not delivered) and frees its key. With `queuedOnly`, a
   * turn already typing or typed stays. True when a turn was dropped.
   */
  drop(caseId: string, options?: { queuedOnly?: boolean }): boolean;
  /** True while a turn of the case waits to be typed or confirmed. */
  isPending(caseId: string): boolean;
  /** Where the case's turn is, or null when none is pending. */
  stage(caseId: string): 'queued' | 'typing' | 'typed' | null;
}

/** "Always allow in this project" rules (spec 2.6); built in Task 5c. */
export interface RuleStore {
  add(projectId: string, ruleText: string, caseId: string): RuleRow;
  remove(ruleId: string): void;
  listForProject(projectId: string): string[];
  refusal(
    ruleText: string,
    ctx: { cwd: string; worktree: string; projectId: string; fullCommand?: string },
  ): Promise<string | null>;
}

/**
 * Case facts as stored in SQLite JSON (`cases.facts`). Extends the shared `CaseFacts` (which
 * carries `noVerdict`) with service-owned fields (`openedParked`, `terminalOnly`, `stall`,
 * `pauseLimits`, `alwaysAllowRefusal`, `allowRefused`).
 */
export type StoredFacts = CaseFacts & {
  openedParked?: true;
  terminalOnly?: boolean;
  stall?: CaseView['stall'];
  pauseLimits?: CaseView['pauseLimits'];
  alwaysAllowRefusal?: string | null;
  allowRefused?: string | null;
};

/**
 * A case the app derives from its own signals (auto-block, auto-paused, stalled, text question,
 * terminal-only; spec 4.1). Task 5c owns this shape and may extend it.
 */
export interface DerivedCaseRequest {
  sessionId: string;
  kind: CaseKind;
  /** Goes into the key's `toolUseId`: `stop:<event id>`, `stall:<time>`, `terminal:<time>`, or the `PermissionDenied` `tool_use_id`. */
  derivedId: string;
  toolName: string | null;
  input: unknown;
  facts: Partial<StoredFacts>;
  counted: boolean;
  cwd?: string;
  lastAssistantMessage?: string | null;
  terminalOnly?: boolean;
}

export interface CaseServiceDeps {
  store: Store;
  keys: DecisionKeys;
  clock: () => Date;
  classify: (input: ClassifyInput & { sessionId?: string }) => Promise<Verdict>;
  pty: PtyDelivery;
  rules: RuleStore;
  ready: () => boolean;
  publish: (m: StreamMessage) => void;
  audit: (e: AuditEntry) => void;
  blastSummary?: (caseId: string) => string | null;
  computeBlast?: (input: ClassifyInput & { sessionId?: string }) => Promise<BlastResult>;
  /** M3 wave 1: when this app run started (ISO time); not read yet. */
  runStartedAt?: string;
}

export interface CaseService {
  open(req: OpenCaseRequest, caller: Caller): Promise<OpenCaseResponse>;
  poll(
    caseId: string,
    q: { sessionId: string; nonce: string; waitSeconds: number },
    abort: AbortSignal,
  ): Promise<AnswerPollResponse | 'unknown'>;
  decide(caseId: string, input: { decision: Decision; holdMs: number | null }): Promise<CaseView>;
  sendAgain(caseId: string, holdMs: number | null): Promise<CaseView>;
  signal(s: CaseSignal): void;
  /**
   * A `UserPromptSubmit` whose prompt hash is a turn the PTY delivery typed: logs
   * `case.delivered` (via `pty`) and starts the release clock (spec 1.4, 1.5). Returns the
   * case id, or null when the prompt was no pending delivery. Task 5c's signals call it.
   */
  confirmDelivery(sessionId: string, promptSha256: string): string | null;
  openDerived(r: DerivedCaseRequest): Promise<CaseView | null>;
  closeDerived(sessionId: string, kind: CaseKind, reason: string): void;
  importParked(records: readonly ParkRecord[]): void;
  /** Task 0 returns `stalledOpen: []` after today's work. */
  reopenAfterRestart(): { stalledOpen: StalledOpen[] };
  onSessionResumed(sessionId: string): void;
  sweep(): void;
  count(): NeedsYouCount;
  inbox(): InboxView;
  get(caseId: string): CaseView | undefined;
  onChange(fn: (c: CaseView, meta: CaseChangeMeta) => void): () => void;
  /**
   * Closes the open cases of a session being removed (M3 wave 1, A2). Called inside the
   * caller's `store.transaction`; appends only; side effects only in `settle`. Stub: nothing.
   */
  closeForRemoval(sessionId: string): RemovalEffects;
  /** Closes cases whose session is gone (M3 wave 1). Stub: nothing. */
  closeOrphans(): void;
  /** Stub: `{ counted: 0, stalled: false }`. */
  sessionCases(sessionId: string): SessionCases;
  /** Starts a server-measured hold on a case (M3 wave 1, A8). Stub: 404. */
  startHold(caseId: string): { holdId: string };
  /** Cancels a hold (pointer up early or away). Stub: 404. */
  cancelHold(caseId: string, holdId: string): void;
  /**
   * Uses a hold and returns its server-measured length in ms. Throws
   * `HttpError(422, HOLD_MESSAGE, 'holdId')` unless the hold is live, not cancelled, of this
   * case, unused, at least `HOLD_MS` and at most `HOLD_MAX_AGE_MS` old. Stub: 404.
   */
  claimHold(caseId: string, holdId: string): number;
  /** The full call of a case from app memory; null once freed or never kept. */
  callOf(caseId: string): CaseCall | null;
}

/** The parts of a request an answer is bound to. */
export interface Bound {
  askerNonce: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
}

/** Appends one event of a case's session (inside the caller's transaction). */
export type AppendEvent = <T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  where: { sessionId: string; projectId: string | null },
  id?: string,
) => void;

/** Signs an answer for an asker with the app's decision key. */
export type SignAnswer = (caseId: string, bound: Bound, answer: HookAnswer) => SignedAnswer;
