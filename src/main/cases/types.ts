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
import type { CaseKind, CaseSignalKind, Classify, Decision } from '../../shared/cases';
import type { AuditEntry, CaseFacts, EventPayloads, EventType } from '../../shared/events';
import type { ParkRecord } from '../../shared/park-record';
import type { SignedAnswer } from '../../shared/signed-types';
import type { Caller } from '../api/router';
import type { Store } from '../store/event-log';
import type { RuleRow } from '../store/projections';
import type { DecisionKeys } from './decision-keys';
import type { HookAnswer } from './hook-output';

/** A signal that can end a case without a decision (spec 4.2); Task 5b handles it. */
export interface CaseSignal {
  origin: 'app' | 'hook';
  sessionId: string;
  kind: CaseSignalKind;
  toolUseId?: string;
}

/** Types a PTY turn into a session when it is safe (spec 1.5); built in Task 5b. */
export interface PtyDelivery {
  enqueue(caseId: string, sessionId: string, text: string): void;
  tick(): void;
  /** The case id whose typed text has this hash, or null. */
  onPromptSubmitted(sessionId: string, promptSha256: string): string | null;
  /** True when Orchtopus typed the prompt with this hash (it never ends a deny window). */
  isOwnPrompt(sessionId: string, promptSha256: string): boolean;
}

/** "Always allow in this project" rules (spec 2.6); built in Task 5c. */
export interface RuleStore {
  add(projectId: string, ruleText: string, caseId: string): RuleRow;
  remove(ruleId: string): void;
  listForProject(projectId: string): string[];
  refusal(
    ruleText: string,
    ctx: { cwd: string; worktree: string; projectId: string },
  ): Promise<string | null>;
}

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
  facts: Partial<CaseFacts>;
  counted: boolean;
}

export interface CaseServiceDeps {
  store: Store;
  keys: DecisionKeys;
  clock: () => Date;
  classify: Classify;
  pty: PtyDelivery;
  rules: RuleStore;
  ready: () => boolean;
  publish: (m: StreamMessage) => void;
  audit: (e: AuditEntry) => void;
  blastSummary?: (caseId: string) => string | null;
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
  openDerived(r: DerivedCaseRequest): Promise<CaseView | null>;
  closeDerived(sessionId: string, kind: CaseKind, reason: string): void;
  importParked(records: readonly ParkRecord[]): void;
  reopenAfterRestart(): void;
  onSessionResumed(sessionId: string): void;
  sweep(): void;
  count(): NeedsYouCount;
  inbox(): InboxView;
  get(caseId: string): CaseView | undefined;
  onChange(fn: (c: CaseView) => void): () => void;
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
