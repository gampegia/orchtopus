// Constants and pure helpers of the case service (spec 1, 2.2, 4.1 to 4.3).
import { GUARD_INSTALL_TEXT, type NoticeView } from '../../shared/api-types';
import type { CaseKind, CaseSignalKind, CloseSignal, Decision } from '../../shared/cases';
import type { CaseDecidedPayload, IntegrityChangedPayload } from '../../shared/events';
import { sha256Hex } from '../../shared/hash';
import { redact } from '../../shared/redact';
import type { Db } from '../store/db';
import { listCases, type CaseRow } from '../store/projections';
import type { OpenEffects } from './check-order';
import type { CaseSignal, StoredFacts } from './types';

export const OPEN_ROUTE = 'POST /v1/cases';
export const DESCRIPTION_MAX = 1000;
/** O: a warm classify takes about 0.1 ms, one with git calls about 0.3 s each; past this it failed. */
export const CLASSIFY_TIMEOUT_MS = 5000;
/** The 409 of an allow on a case whose danger check failed and still fails (spec X4 ruling). */
export const CHECK_FAILED_MESSAGE = 'The danger check failed; this command cannot be allowed now.';
/** Audit reasons of a failed danger check, one per path (Z3). */
export const CHECK_FAILED_AUDIT = 'The danger check failed; the call is parked';
export const CHECK_FAILED_JOINED_AUDIT =
  'The danger check failed; the call joined its case and is parked';
export const CHECK_FAILED_RETRY_AUDIT =
  'The danger check failed; the call is a retry and was answered from its case';
export const CHECK_FAILED_NO_CASE_AUDIT = 'The danger check failed; no case was opened';
/** The 422 of Always allow on a card that offers no rule (auto mode, spec 4.1). */
export const NO_RULE_MESSAGE = 'This card offers no rule to always allow';
/** The refusal of an always-allow rule whose check failed or timed out. */
export const RULE_UNVERIFIED = 'Unable to verify this rule right now.';
/** The 422 of a danger allow or send again without a full hold. */
export const HOLD_MESSAGE = 'Hold the button to allow a dangerous command';
/** The inbox text of a dangerous command that ran without a hold (spec 4.2 signal 4). */
export const RAN_WITHOUT_HOLD_TEXT =
  'A dangerous command ran without a hold. Check what it changed in the session.';

/** Signals that tell a danger case its asker is gone: it parks (spec 4.2). */
export const ASKER_GONE: ReadonlySet<CaseSignalKind> = new Set([
  'request-closed',
  'idle-without-stop',
  'next-turn',
  'turn-stopped',
]);

/** True when the case's latest decision was delivered (a `case.delivered` at or after it). */
export function deliveredForLatest(row: CaseRow): boolean {
  return row.deliveredAt !== null && row.decidedAt !== null && row.deliveredAt >= row.decidedAt;
}

/**
 * Signals about one call: they need its `tool_use_id` or its input hash. A PostToolUse or a
 * closed request without either matches nothing (X8, C9). The others are about the session.
 */
export const CALL_SIGNALS: ReadonlySet<CaseSignalKind> = new Set([
  'tool-finished',
  'request-closed',
]);

/** True when the signal is about this case: its call, or every case of the session. */
export function signalMatches(row: CaseRow, s: CaseSignal): boolean {
  if (s.toolUseId === undefined && s.inputHash === undefined) return !CALL_SIGNALS.has(s.kind);
  if (s.toolUseId !== undefined && row.toolUseId === s.toolUseId) return true;
  // A `PermissionRequest` case has no tool_use_id (K7): its PostToolUse matches by input.
  return (
    s.inputHash !== undefined &&
    row.toolUseId === null &&
    row.inputHash === s.inputHash &&
    (s.cwd === undefined || row.cwd === s.cwd)
  );
}

/** The decision as the log keeps it: no free text, a deny note as its SHA-256 only. */
export function decisionPayload(
  decision: Decision,
  ruleId?: string,
): CaseDecidedPayload['decision'] {
  switch (decision.kind) {
    case 'deny':
      return {
        kind: 'deny',
        stop: decision.stop,
        ...(decision.note === null ? {} : { noteSha256: sha256Hex(decision.note) }),
      };
    case 'allow-always':
      return ruleId === undefined ? { kind: 'allow-always' } : { kind: 'allow-always', ruleId };
    case 'answer':
      return { kind: 'answer', answerCount: Object.keys(decision.answers).length };
    default:
      return { kind: decision.kind };
  }
}

/** Case order rank in the inbox and above sessions (spec 4.3). */
export const CASE_RANK: Readonly<Record<CaseKind, number>> = {
  danger: 0,
  permission: 1,
  question: 1,
  'auto-block': 2,
  stalled: 3,
  'auto-paused': 4,
};

export const VALID_CLOSE_SIGNALS: ReadonlySet<string> = new Set<CloseSignal>([
  'request-closed',
  'terminal-answer',
  'idle-without-stop',
  'tool-finished',
  'next-turn',
  'turn-stopped',
  'session-gone',
  'restart',
]);

export function asCloseSignal(reason: string): CloseSignal {
  return VALID_CLOSE_SIGNALS.has(reason) ? (reason as CloseSignal) : 'request-closed';
}

export function cmpText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function noticeFromEvent(row: { id: string; at: string; payload: string }): NoticeView {
  const payload = JSON.parse(row.payload) as IntegrityChangedPayload;
  if (payload.kind === 'guard-install') {
    return { id: row.id, kind: 'guard-install', at: row.at, text: GUARD_INSTALL_TEXT };
  }
  const text =
    payload.kind === 'ran-without-hold'
      ? RAN_WITHOUT_HOLD_TEXT
      : payload.reverted
        ? `Orchtopus file changed and was restored: ${redact(payload.path)}`
        : `Orchtopus file changed: ${redact(payload.path)}`;
  return { id: row.id, kind: 'integrity', at: row.at, text };
}

export const NO_VERDICT = { noVerdict: true } as const;

export function hasNoVerdict(row: CaseRow): boolean {
  return (row.facts as StoredFacts).noVerdict === true;
}

export function isTerminalOnly(row: CaseRow): boolean {
  return row.kind === 'permission' && (row.facts as StoredFacts).terminalOnly === true;
}

export function isTextQuestion(row: CaseRow): boolean {
  return row.kind === 'question' && (row.facts as StoredFacts).questions === null;
}

/**
 * True for a case the app derived itself (C11): a hook asker opened none of these, so a
 * derived close never takes a hook case. Danger cases are hook cases unless an auto-block
 * opened them parked.
 */
export function isDerivedRow(row: CaseRow): boolean {
  switch (row.kind) {
    case 'permission':
      return isTerminalOnly(row);
    case 'question':
      return isTextQuestion(row) && (row.toolUseId?.startsWith('stop:') ?? false);
    case 'danger':
      return (row.facts as StoredFacts).openedParked === true;
    default:
      return true;
  }
}

/**
 * True while the session has an open case whose asker or terminal prompt waits for an answer:
 * a permission (terminal-only included), an `AskUserQuestion` or a held danger call. A text
 * question is not one: its turn ended and the prompt line takes a new turn (spec 1.5, F7).
 */
export function hasLivePrompt(db: Db, sessionId: string): boolean {
  return listCases(db, {
    sessionId,
    kinds: ['permission', 'question', 'danger'],
    states: ['open'],
  }).some((row) => row.kind !== 'question' || !isDerivedRow(row));
}

/** The decisions each case kind's card offers (spec 4.1). */
export const OFFERED: Readonly<Record<CaseKind, ReadonlySet<Decision['kind']>>> = {
  permission: new Set(['allow', 'allow-always', 'deny']),
  question: new Set(['answer', 'deny']),
  danger: new Set(['allow', 'deny']),
  'auto-block': new Set(['allow', 'dismiss']),
  'auto-paused': new Set(['dismiss']),
  stalled: new Set(),
};

/** Bounds a `classify` call to `CLASSIFY_TIMEOUT_MS` so a hanging detector fails closed. */
export async function withClassifyTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('classify timed out'));
    }, CLASSIFY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function newEffects(): OpenEffects {
  return { touched: [], audits: [], after: [], claimed: [] };
}
