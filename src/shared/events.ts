// Event types of the append-only event log and their payloads.
// The log is the source of truth; the tables in src/main/store/projections.ts are derived from it.
// No payload holds command text, prompt text or a token: SHA-256 and text that went through
// `redact` (src/shared/redact.ts) where the event is built (M2).
import type { Question } from './api-types';
import type { CaseKind, CloseSignal, Decision } from './cases';

/** Kinds of logged actions (src/main/store/actions.ts). */
export type ActionKind =
  | 'project.add'
  | 'project.remove'
  | 'session.start'
  | 'session.open'
  | 'session.stop'
  | 'session.remove';

/** The state words of the session list (spec section 6). */
export type StateWord = 'running' | 'needs-you' | 'idle' | 'stopped' | 'failed';

/** Session types. M1 only creates feature sessions. */
export type SessionType = 'feature';

export interface ProjectAddedPayload {
  name: string;
  path: string;
  /** The project config as written to project.json. */
  config: unknown;
}

export interface ProjectUpdatedPayload {
  name?: string;
  path?: string;
  config?: unknown;
}

export type ProjectRemovedPayload = Record<string, never>;

export interface SessionCreatedPayload {
  task: string;
  branch: string;
  worktreePath: string;
  type?: SessionType;
  mode: string;
  model: string | null;
  effort: string | null;
}

/** A Claude Code process was started (first start, or a resume). */
export interface SessionStartedPayload {
  claudeSessionId: string | null;
  shortId: string | null;
  /** When the process started. Defaults to the event time. */
  processStartedAt?: string;
}

/** One entry from `claude agents --json`, or null when the session is missing from it. */
export interface SessionObservedPayload {
  observed: unknown;
  claudeSessionId?: string;
  shortId?: string;
}

export interface SessionStatePayload {
  word: StateWord;
  reason?: string | null;
  /** Set when the start failed; the reason shown in the session header. */
  startFailed?: string | null;
  /** Set when a start or resume begins (true) or ends; kept in session_state.starting. */
  starting?: boolean;
}

export type SessionRemovedPayload = Record<string, never>;

export interface HookReceivedPayload {
  hookEventName: string;
  /** Hook payload fields the app needs. */
  data?: unknown;
}

export interface StatuslineReceivedPayload {
  /** Context fill in percent, or null when unknown. */
  contextPct?: number | null;
  rateLimits?: unknown;
  /** Model id from the status line, or null when unknown. */
  model?: string | null;
}

export interface ActionStartedPayload {
  actionId: string;
  kind: ActionKind;
  params: unknown;
}

export interface ActionStepPayload {
  actionId: string;
  name: string;
  result: unknown;
}

export interface ActionFinishedPayload {
  actionId: string;
  result: unknown;
}

export interface ActionFailedPayload {
  actionId: string;
  error: string;
}

export interface SpoolDamagedPayload {
  /** File in spool\damaged\ that keeps the line. */
  file: string;
  /** Line in that file, when the event is about one line. An import reports all at once. */
  line?: number;
  reason: string;
  /** Number of damaged lines kept in that file by one import. */
  count?: number;
}

/**
 * The card facts a case keeps in the log (`case.opened`). Every text in it is redacted where the
 * event is built; the full command stays in app memory only.
 */
export interface CaseFacts {
  title: string;
  description: string | null;
  ruleIds: string[];
  /** The classifier's category of an auto-block. */
  category: string | null;
  outsideWorktree: boolean;
  hiddenCharCount: number;
  /** The questions of an `AskUserQuestion` call; null otherwise. */
  questions: Question[] | null;
  /** The rule "Always allow" would add, or null. */
  suggestedRule: string | null;
  shellFlags: { sandboxOff: boolean; background: boolean } | null;
  /** When the asker stops waiting, or null. */
  waitUntil: string | null;
  /**
   * A danger case opened parked because the danger check failed (fail closed, X4): nobody waits
   * for it and its answer is a signed park. Left out on every other case.
   */
  noVerdict?: true;
}

/** Where a case came from: a hook asker, the guard, the app's own signals, or a spool record. */
export type CaseOrigin = 'hook' | 'guard' | 'derived' | 'spool';

/** The asker that opened, joined or re-sent a request. */
export type AskerVia = 'helper' | 'guard';

export interface CaseOpenedPayload {
  caseId: string;
  sessionId: string;
  projectId: string;
  kind: CaseKind;
  /** `caseKeyString` of the case key. */
  key: string;
  toolName: string | null;
  toolUseId: string | null;
  inputHash: string;
  cwd: string;
  /** The command or input as the redaction helper leaves it; never the full text. */
  redactedText: string | null;
  facts: CaseFacts;
  /** Part of the needs-you count. */
  counted: boolean;
  state: 'open' | 'parked';
  origin: CaseOrigin;
}

export interface CaseJoinedPayload {
  caseId: string;
  reason: 'asker' | 'identical' | 'retry-parked' | 'retry-denied' | 'turn-stop';
  via: AskerVia | 'app';
}

/** `parked → open`: the asker re-sent its request inside its deadline. */
export interface CaseReopenedPayload {
  caseId: string;
  via: AskerVia;
}

export interface CaseDecidedPayload {
  caseId: string;
  /** The decision without free text: a deny note is kept as its SHA-256 only. */
  decision: {
    kind: Decision['kind'];
    ruleId?: string;
    stop?: boolean;
    noteSha256?: string;
    answerCount?: number;
  };
  /** How long the danger button was held, or null when no hold was needed. */
  holdMs: number | null;
}

export interface CaseDeliveredPayload {
  caseId: string;
  via: 'asker' | 'pty';
  /** SHA-256 of the typed PTY turn, confirmed by `UserPromptSubmit`; null for an asker. */
  promptSha256: string | null;
  releaseExpiresAt: string | null;
}

export interface CaseClosedPayload {
  caseId: string;
  signal: CloseSignal;
  /** M3 wave 1 (A9): how the terminal answered, when known. Old events have none. */
  direction?: 'allowed' | 'not-allowed';
}

export interface CaseParkedPayload {
  caseId: string;
  reason: 'deadline' | 'asker-gone' | 'restart' | 'app-unreachable' | 'classify-failed';
}

export interface ReleaseCreatedPayload {
  releaseId: string;
  caseId: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
  /** Null until the PTY delivery of a parked case is confirmed (spec 1.5). */
  expiresAt: string | null;
}

export interface ReleaseUsedPayload {
  releaseId: string;
  /** The `tool_use_id` that claimed the release. */
  usedBy: string;
  via: AskerVia;
}

export interface ReleaseExpiredPayload {
  releaseId: string;
  reason: 'ttl' | 'restart' | 'session-resume' | 'session-gone';
}

export interface RuleAddedPayload {
  ruleId: string;
  projectId: string;
  /** The rule as `redact` leaves it (the rule store refuses rules `redact` would change). */
  ruleText: string;
  version: number;
}

export interface RuleRemovedPayload {
  ruleId: string;
}

/** A red inbox entry (spec 2.3, 4.2 signal 4); not a case. */
export type IntegrityChangedPayload =
  | {
      kind: 'file-changed';
      path: string;
      expectedSha256: string;
      actualSha256: string;
      reverted: boolean;
    }
  | { kind: 'ran-without-hold'; caseId: string; sessionId: string; toolUseId: string }
  // M3 wave 1 (E2): the guard could not be installed at startup, so no session can start.
  | { kind: 'guard-install' };

export interface GuardRestoredPayload {
  files: string[];
}

// M3 wave 1 (C3c). Appended only from Task 4.9 on; the projections ignore them. Trust entries
// are their own events: a `rule.added` would reach `permissions.allow` through `listForProject`.

/** A program the user trusts in a project: lowercase name without extension, resolved path. */
export interface TrustAddedPayload {
  trustId: string;
  projectId: string;
  program: string;
  path: string;
}

export interface TrustRemovedPayload {
  trustId: string;
}

export interface DetectorSettingsSetPayload {
  projectId: string;
  holdUnknownPrograms: boolean;
}

/** A refused request (403 or 422): which route, which capability was presented, and why. */
export interface AuditEntry {
  route: string;
  presented: 'ui' | 'hook' | 'none';
  sessionId: string | null;
  reason: string;
}

export interface StoreScrubbedPayload {
  promptsReplaced: number;
  paramsReplaced: number;
}

/** Maps every event type to its payload. */
export interface EventPayloads {
  'project.added': ProjectAddedPayload;
  'project.updated': ProjectUpdatedPayload;
  'project.removed': ProjectRemovedPayload;
  'session.created': SessionCreatedPayload;
  'session.started': SessionStartedPayload;
  'session.observed': SessionObservedPayload;
  'session.state': SessionStatePayload;
  'session.removed': SessionRemovedPayload;
  'hook.received': HookReceivedPayload;
  'statusline.received': StatuslineReceivedPayload;
  'action.started': ActionStartedPayload;
  'action.step': ActionStepPayload;
  'action.finished': ActionFinishedPayload;
  'action.failed': ActionFailedPayload;
  'spool.damaged': SpoolDamagedPayload;
  'case.opened': CaseOpenedPayload;
  'case.joined': CaseJoinedPayload;
  'case.reopened': CaseReopenedPayload;
  'case.decided': CaseDecidedPayload;
  'case.delivered': CaseDeliveredPayload;
  'case.closed': CaseClosedPayload;
  'case.parked': CaseParkedPayload;
  'release.created': ReleaseCreatedPayload;
  'release.used': ReleaseUsedPayload;
  'release.expired': ReleaseExpiredPayload;
  'rule.added': RuleAddedPayload;
  'rule.removed': RuleRemovedPayload;
  'integrity.changed': IntegrityChangedPayload;
  'guard.restored': GuardRestoredPayload;
  'audit.refused': AuditEntry;
  'store.scrubbed': StoreScrubbedPayload;
  'trust.added': TrustAddedPayload;
  'trust.removed': TrustRemovedPayload;
  'detector.settings-set': DetectorSettingsSetPayload;
}

export type EventType = keyof EventPayloads;
