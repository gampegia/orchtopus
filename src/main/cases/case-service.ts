// The case service (spec section 1, 2.2): every thing that needs the user is one case. Cases are
// a projection of the event log; this service checks each change against the one transition
// table, logs it, then tells the asker. The full command text and tool input of a case live
// only in app memory (case-memory.ts, spec 3.5); events carry SHA-256 and redacted text.
//
// Task 5a builds open, join, the check order, releases, import of parked records, views and the
// minimum of decide and poll. Task 5b adds the decisions, close signals, restart rules and the
// PTY delivery. Task 5c (derived cases, rule store, inbox) completes the methods that still
// throw "not implemented".
import { randomUUID } from 'node:crypto';
import type {
  AnswerPollResponse,
  CaseView,
  DeliveryState,
  InboxView,
  NeedsYouCount,
  NoticeView,
  OpenCaseRequest,
  OpenCaseResponse,
  StreamMessage,
} from '../../shared/api-types';
import {
  caseKeyString,
  type CaseKind,
  type CaseSignalKind,
  type CloseSignal,
  type Decision,
  type Verdict,
} from '../../shared/cases';
import { FINAL_CASES_KEPT } from '../../shared/client-state';
import type {
  AuditEntry,
  CaseDecidedPayload,
  CaseFacts,
  CaseOpenedPayload,
  CaseParkedPayload,
  IntegrityChangedPayload,
} from '../../shared/events';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { showHidden } from '../../shared/hidden-chars';
import { capParkCommand, type ParkRecord } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import { SIGNATURE_TTL_S } from '../../shared/signed-types';
import { shellFlags } from '../../shared/tool-input';
import { capText, isIsoTime } from '../../shared/wire-values';
import { HttpError, type Caller } from '../api/router';
import {
  findCaseByKey,
  getCase,
  getSession,
  listCases,
  releaseUsedBy,
  type CaseRow,
  type SessionRow,
} from '../store/projections';
import { HOLD_DEADLINE_S, HOLD_MS, HOOK_TIMEOUT_S, POLL_S, REJOIN_S } from '../timings';
import { createAnswerWait } from './answer-wait';
import { createCaseMemories, type Asker, type CaseMemory } from './case-memory';
import {
  caseView,
  displayText,
  questionsOf,
  shellCommand,
  stringField,
  suggestedRuleOf,
  titleOf,
} from './case-view';
import {
  caseKeyOf,
  checkOrder,
  decisionOfRow,
  denyEventId,
  SPOOL_CASE_PREFIX,
  spoolTextMatches,
  type CheckOrderContext,
  type OpenEffects,
} from './check-order';
import { answerOutput, parkOutput } from './hook-output';
import { ptyMessage } from './pty-message';
import { createReleases, isReleaseExpired } from './releases';
import { assertTransition } from './transitions';
import type {
  AppendEvent,
  CaseService,
  CaseServiceDeps,
  CaseSignal,
  DerivedCaseRequest,
  SignAnswer,
  StoredFacts,
} from './types';

const OPEN_ROUTE = 'POST /v1/cases';
const DESCRIPTION_MAX = 1000;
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
/** The 422 of a danger allow or send again without a full hold. */
export const HOLD_MESSAGE = 'Hold the button to allow a dangerous command';
/** The inbox text of a dangerous command that ran without a hold (spec 4.2 signal 4). */
export const RAN_WITHOUT_HOLD_TEXT =
  'A dangerous command ran without a hold. Check what it changed in the session.';

/** Signals that tell a danger case its asker is gone: it parks (spec 4.2). */
const ASKER_GONE: ReadonlySet<CaseSignalKind> = new Set([
  'request-closed',
  'idle-without-stop',
  'next-turn',
  'turn-stopped',
]);

/** True when the case's latest decision was delivered (a `case.delivered` at or after it). */
function deliveredForLatest(row: CaseRow): boolean {
  return row.deliveredAt !== null && row.decidedAt !== null && row.deliveredAt >= row.decidedAt;
}

/**
 * Signals about one call: they need its `tool_use_id` or its input hash. A PostToolUse or a
 * closed request without either matches nothing (X8, C9). The others are about the session.
 */
const CALL_SIGNALS: ReadonlySet<CaseSignalKind> = new Set(['tool-finished', 'request-closed']);

/** True when the signal is about this case: its call, or every case of the session. */
function signalMatches(row: CaseRow, s: CaseSignal): boolean {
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
function decisionPayload(decision: Decision, ruleId?: string): CaseDecidedPayload['decision'] {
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
const CASE_RANK: Readonly<Record<CaseKind, number>> = {
  danger: 0,
  permission: 1,
  question: 1,
  'auto-block': 2,
  stalled: 3,
  'auto-paused': 4,
};

const VALID_CLOSE_SIGNALS: ReadonlySet<string> = new Set<CloseSignal>([
  'request-closed',
  'terminal-answer',
  'idle-without-stop',
  'tool-finished',
  'next-turn',
  'turn-stopped',
  'session-gone',
  'restart',
]);

function asCloseSignal(reason: string): CloseSignal {
  return VALID_CLOSE_SIGNALS.has(reason) ? (reason as CloseSignal) : 'request-closed';
}

function cmpText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function noticeFromEvent(row: { id: string; at: string; payload: string }): NoticeView {
  const payload = JSON.parse(row.payload) as IntegrityChangedPayload;
  const text =
    payload.kind === 'ran-without-hold'
      ? RAN_WITHOUT_HOLD_TEXT
      : payload.reverted
        ? `Orchtopus file changed and was restored: ${redact(payload.path)}`
        : `Orchtopus file changed: ${redact(payload.path)}`;
  return { id: row.id, kind: 'integrity', at: row.at, text };
}

const NO_VERDICT = { noVerdict: true } as const;

function hasNoVerdict(row: CaseRow): boolean {
  return (row.facts as StoredFacts).noVerdict === true;
}

function isTerminalOnly(row: CaseRow): boolean {
  return row.kind === 'permission' && (row.facts as StoredFacts).terminalOnly === true;
}

function isTextQuestion(row: CaseRow): boolean {
  return row.kind === 'question' && (row.facts as StoredFacts).questions === null;
}

/** The decisions each case kind's card offers (spec 4.1). */
const OFFERED: Readonly<Record<CaseKind, ReadonlySet<Decision['kind']>>> = {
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

function newEffects(): OpenEffects {
  return { touched: [], audits: [], after: [], claimed: [] };
}

export function createCaseService(deps: CaseServiceDeps): CaseService {
  const { store } = deps;
  const db = store.db;
  const releases = createReleases({ store, clock: deps.clock });
  const memory = createCaseMemories();
  const listeners = new Set<(c: CaseView) => void>();
  const answerWait = createAnswerWait();
  /**
   * Decisions of this app run that have not reached the session yet (an asker still to poll,
   * or a PTY turn still to type or confirm). A close signal that beats them marks them.
   */
  const awaiting = new Set<string>();
  /** Deliveries that will not happen: the terminal answered first, or a restart dropped them. */
  const notDelivered = new Map<string, 'not-delivered-terminal' | 'not-delivered-restart'>();
  /** After a restart: open asker cases that must be re-sent before `until` (spec 1.1). */
  let rejoin: { until: number; caseIds: string[] } | null = null;

  const append: AppendEvent = (type, payload, where, id = randomUUID()) => {
    store.append({
      id,
      type,
      at: deps.clock().toISOString(),
      sessionId: where.sessionId,
      ...(where.projectId === null ? {} : { projectId: where.projectId }),
      payload,
    });
  };

  const sign: SignAnswer = (caseId, bound, answer) =>
    deps.keys.sign({
      v: 1,
      caseId,
      askerNonce: bound.askerNonce,
      sessionId: bound.sessionId,
      inputHash: bound.inputHash,
      cwd: bound.cwd,
      expiresAt: new Date(deps.clock().getTime() + SIGNATURE_TTL_S * 1000).toISOString(),
      outcome: answer.outcome,
      hookOutput: answer.hookOutput,
    });

  const viewContext = {
    db,
    clock: deps.clock,
    memory,
    releases,
    blastSummary: deps.blastSummary,
    deliveryState: (row: CaseRow) => deliveryStateOf(row),
  };
  const orderContext: CheckOrderContext = { db, releases, memory, pty: deps.pty, append, sign };

  function get(caseId: string): CaseView | undefined {
    const row = getCase(db, caseId);
    return row ? caseView(viewContext, row) : undefined;
  }

  /**
   * After a commit: apply memory changes, log refusals, free memory a final case no longer
   * needs, publish the view, tell listeners and wake the polls of each touched case. Nothing
   * here may fail the request whose events are already committed.
   */
  function settle(effects: OpenEffects): void {
    for (const fn of effects.after) fn();
    for (const entry of effects.audits) deps.audit(entry);
    for (const caseId of new Set(effects.touched)) {
      memory.prune(caseId, getCase(db, caseId)?.state);
      const v = get(caseId);
      if (v) {
        publish({ v: 1, kind: 'case', case: v });
        for (const fn of listeners) {
          try {
            fn(v);
          } catch {
            // A failing listener must not stop the others or the asker's answer.
          }
        }
      }
      answerWait.wake(caseId);
    }
    if (effects.touched.length > 0) {
      publish({ v: 1, kind: 'count', count: count() });
    }
  }

  function publish(message: StreamMessage): void {
    try {
      deps.publish(message);
    } catch {
      // A failing stream must not turn a committed change into an error for the asker.
    }
  }

  /** How the latest decision reaches the session (spec 1.5, 4.2). */
  function deliveryStateOf(row: CaseRow): DeliveryState {
    if (deps.pty.isPending(row.id)) return 'waiting';
    const marked = notDelivered.get(row.id);
    if (marked !== undefined) return marked;
    return deliveredForLatest(row) ? 'delivered' : 'none';
  }

  /** True while an asker of the case waits for its answer and its deadline has not passed. */
  function askerWaits(caseId: string): boolean {
    const now = deps.clock().getTime();
    return [...(memory.get(caseId)?.askers.values() ?? [])].some(
      (a) => a.answer === undefined && Date.parse(a.deadlineAt) > now,
    );
  }

  /**
   * True when a decided case's decision goes through the PTY (spec 1.5): an auto-block allow, a
   * danger allow whose release waits for a confirmed delivery (no expiry) and was not used, and
   * a danger deny made while the case was parked. Read from the log, so it holds after a
   * restart.
   */
  function deliversByPty(row: CaseRow): boolean {
    if (row.state !== 'decided') return false;
    if (row.kind === 'auto-block') return row.decision?.kind === 'allow';
    if (row.kind !== 'danger') return false;
    if (row.decision?.kind === 'allow') {
      const release = releases.latestOfCase(row.id);
      return release !== undefined && release.expiresAt === null && release.usedBy === null;
    }
    if (row.decision?.kind === 'deny') {
      return (
        row.parkReason !== null ||
        row.id.startsWith(SPOOL_CASE_PREFIX) ||
        (row.facts as StoredFacts).openedParked === true
      );
    }
    return false;
  }

  /** Queues the PTY turn of a decision; call after the commit. */
  function enqueueTurn(caseId: string, decision: Decision): void {
    const row = getCase(db, caseId);
    if (!row || (row.kind !== 'danger' && row.kind !== 'auto-block')) return;
    const risk = row.kind === 'danger' ? row.facts.ruleIds : [row.facts.category ?? ''];
    const text = ptyMessage({ kind: row.kind, decision, command: row.text, risk });
    if (text === null) return;
    notDelivered.delete(caseId);
    awaiting.add(caseId);
    deps.pty.enqueue(caseId, row.sessionId, text);
  }

  /** `case.delivered` for an asker that got the latest decision. Inside a transaction. */
  function deliveredToAsker(row: CaseRow, effects: OpenEffects): void {
    if (deliveredForLatest(row)) return;
    const where = { sessionId: row.sessionId, projectId: row.projectId };
    append(
      'case.delivered',
      { caseId: row.id, via: 'asker', promptSha256: null, releaseExpiresAt: null },
      where,
    );
    effects.after.push(() => {
      awaiting.delete(row.id);
      // An asker or a retry got it first: a turn not typed yet is no longer needed (C2, X4).
      // One already typed stays, so its prompt is still known as our own.
      deps.pty.drop(row.id, { queuedOnly: true });
    });
    effects.touched.push(row.id);
  }

  /** Parks an open danger case. Inside a transaction. */
  function park(row: CaseRow, reason: CaseParkedPayload['reason'], effects: OpenEffects): void {
    assertTransition(row.state, 'parked', { kind: row.kind, origin: 'app' });
    const where = { sessionId: row.sessionId, projectId: row.projectId };
    append('case.parked', { caseId: row.id, reason }, where);
    effects.touched.push(row.id);
    // Nobody waits now: an asker that still polls gets "closed", and a decision goes through
    // the PTY. A re-send inside the deadline reopens the case with a fresh asker.
    effects.after.push(() => {
      for (const asker of memory.get(row.id)?.askers.values() ?? []) {
        if (asker.answer === undefined) asker.answer = { status: 'closed' };
      }
    });
  }

  /** Closes a case elsewhere. Inside a transaction. */
  function close(
    row: CaseRow,
    signal: CloseSignal,
    origin: 'app' | 'hook',
    effects: OpenEffects,
  ): void {
    assertTransition(row.state, 'closed-elsewhere', { kind: row.kind, origin, signal });
    const where = { sessionId: row.sessionId, projectId: row.projectId };
    append('case.closed', { caseId: row.id, signal }, where);
    effects.touched.push(row.id);
  }

  function audit(caller: Caller, reason: string): AuditEntry {
    return { route: OPEN_ROUTE, presented: caller.capability, sessionId: caller.sessionId, reason };
  }

  function refuse(caller: Caller, reason: string, status = 422): never {
    deps.audit(audit(caller, reason));
    throw new HttpError(status, reason);
  }

  function classifyCall(
    session: SessionRow,
    tool: string,
    input: unknown,
    cwd: string,
  ): Promise<Verdict> {
    return withClassifyTimeout(
      deps.classify({
        tool,
        input,
        cwd,
        worktree: session.worktreePath,
        projectId: session.projectId,
      }),
    );
  }

  /** The asker's own deadline; an invalid or far-off one becomes the hold deadline from now. */
  function waitUntilOf(deadlineAt: string): string {
    const now = deps.clock().getTime();
    const deadline = isIsoTime(deadlineAt) ? Date.parse(deadlineAt) : Number.NaN;
    if (Number.isNaN(deadline) || deadline > now + HOOK_TIMEOUT_S * 1000) {
      return new Date(now + HOLD_DEADLINE_S * 1000).toISOString();
    }
    return deadlineAt;
  }

  /** Closes any open `terminalOnly` permission case of `sessionId` when a hook case opens. */
  function closeTerminalOnly(sessionId: string, effects: OpenEffects): void {
    for (const row of listCases(db, { sessionId, kinds: ['permission'], states: ['open'] })) {
      if (isTerminalOnly(row)) close(row, 'request-closed', 'app', effects);
    }
  }

  function factsOf(
    req: OpenCaseRequest,
    session: SessionRow,
    text: string | null,
    ruleIds: string[],
    waitUntil: string | null,
    alwaysAllowRefusal: string | null = null,
  ): StoredFacts {
    const questions = req.kind === 'question' ? questionsOf(req.input) : null;
    // Claude writes a shell call's description and it is outside the hash: never on a danger card.
    const description =
      req.kind === 'danger' ? null : (stringField(req.input, 'description') ?? req.description);
    const rule = suggestedRuleOf(req, session);
    return {
      title: titleOf(req.kind, req.tool, questions),
      description: description === null ? null : capText(redact(description), DESCRIPTION_MAX),
      ruleIds,
      category: null,
      outsideWorktree: false,
      hiddenCharCount: text === null ? 0 : showHidden(text).count,
      questions,
      suggestedRule: rule === null ? null : capParkCommand(redact(rule)),
      shellFlags: shellFlags(req.tool, req.input),
      waitUntil,
      ...(alwaysAllowRefusal === null ? {} : { alwaysAllowRefusal: redact(alwaysAllowRefusal) }),
    };
  }

  function openedPayload(
    req: OpenCaseRequest,
    session: SessionRow,
    caseId: string,
    text: string | null,
    facts: CaseFacts,
  ): CaseOpenedPayload {
    return {
      caseId,
      sessionId: req.sessionId,
      projectId: session.projectId,
      kind: req.kind,
      key: caseKeyOf(req),
      toolName: req.tool,
      toolUseId: req.toolUseId,
      inputHash: req.inputHash,
      cwd: req.cwd,
      redactedText: text === null ? null : capParkCommand(redact(text)),
      facts,
      counted: true,
      state: 'open',
      origin: req.via === 'guard' ? 'guard' : 'hook',
    };
  }

  /**
   * Step 1 of the check order: a hard block becomes a danger case decided `deny` at once, so it
   * is in the log and on the recent list before the asker learns; a retry joins it.
   */
  function hardBlock(
    req: OpenCaseRequest,
    session: SessionRow,
    verdict: Extract<Verdict, { kind: 'hard-block' }>,
    effects: OpenEffects,
  ): OpenCaseResponse {
    const reason = redact(verdict.reason);
    const deny: Decision = { kind: 'deny', note: verdict.reason, stop: false };
    const answer = (caseId: string): OpenCaseResponse => ({
      status: 'answered',
      caseId,
      signed: sign(caseId, req, answerOutput('danger', req.input, deny)),
    });
    // The call's own case first: the guard may have opened it as a hold before this line of
    // the same call got the hard block (Z1). An open or parked case is decided deny now.
    const keyed = findCaseByKey(db, caseKeyOf(req));
    if (keyed && (keyed.state === 'open' || keyed.state === 'parked')) {
      const where = { sessionId: keyed.sessionId, projectId: keyed.projectId };
      assertTransition(keyed.state, 'decided', { kind: keyed.kind, origin: 'app' });
      append(
        'case.decided',
        { caseId: keyed.id, decision: decisionPayload({ ...deny, note: null }), holdMs: null },
        where,
        denyEventId(keyed.id),
      );
      // The asker learns the deny in this answer.
      const decided = getCase(db, keyed.id);
      if (decided) deliveredToAsker(decided, effects);
      effects.after.push(() => {
        memory.of(keyed.id).decision = deny;
      });
      effects.touched.push(keyed.id);
      return answer(keyed.id);
    }
    const earlier = listCases(db, {
      sessionId: req.sessionId,
      kinds: ['danger'],
      states: ['decided'],
    }).filter(
      (c) =>
        c.inputHash === req.inputHash &&
        c.cwd === req.cwd &&
        c.decision?.kind === 'deny' &&
        c.facts.ruleIds.includes(verdict.ruleId),
    );
    // A final case of this call, or an earlier hard block of the same command, is joined.
    const existing = keyed ?? earlier.at(-1);
    if (existing) {
      const where = { sessionId: existing.sessionId, projectId: existing.projectId };
      append('case.joined', { caseId: existing.id, reason: 'identical', via: req.via }, where);
      effects.touched.push(existing.id);
      return answer(existing.id);
    }
    closeTerminalOnly(req.sessionId, effects);
    const caseId = randomUUID();
    const text = displayText(req.tool, req.input);
    const facts = { ...factsOf(req, session, text, [verdict.ruleId], null), description: reason };
    const where = { sessionId: req.sessionId, projectId: session.projectId };
    append('case.opened', openedPayload(req, session, caseId, text, facts), where);
    assertTransition('open', 'decided', { kind: 'danger', origin: 'app' });
    append(
      'case.decided',
      { caseId, decision: decisionPayload({ ...deny, note: null }), holdMs: null },
      where,
      denyEventId(caseId),
    );
    const decided = getCase(db, caseId);
    if (decided) deliveredToAsker(decided, effects);
    effects.after.push(() => {
      memory.of(caseId).decision = deny;
    });
    effects.touched.push(caseId);
    return answer(caseId);
  }

  /** Step 4: open the case or join the one with this key. Runs inside a transaction. */
  function openOrJoin(
    req: OpenCaseRequest,
    session: SessionRow,
    verdict: Verdict | null,
    alwaysAllowRefusal: string | null,
    effects: OpenEffects,
  ): OpenCaseResponse {
    const text = displayText(req.tool, req.input);
    const asker: Asker = {
      via: req.via,
      toolUseId: req.toolUseId,
      deadlineAt: waitUntilOf(req.deadlineAt),
    };
    const existing = findCaseByKey(db, caseKeyOf(req));
    if (existing) {
      if (
        existing.state === 'decided' &&
        (existing.kind === 'permission' || existing.kind === 'question') &&
        notDelivered.get(existing.id) !== 'not-delivered-terminal'
      ) {
        const decision = memory.get(existing.id)?.decision ?? decisionOfRow(existing, db);
        if (decision !== null && decision.kind !== 'dismiss') {
          const signed = sign(existing.id, req, answerOutput(existing.kind, req.input, decision));
          deliveredToAsker(existing, effects);
          return { status: 'answered', caseId: existing.id, signed };
        }
      }
      if (existing.state === 'open' || existing.state === 'parked') {
        closeTerminalOnly(req.sessionId, effects);
      }
      const isNew = !(memory.get(existing.id)?.askers.has(req.askerNonce) ?? false);
      const where = { sessionId: existing.sessionId, projectId: existing.projectId };
      // A re-send inside the asker's own deadline reopens a parked case (spec 1.1); outside it,
      // the case stays parked.
      const inDeadline = Date.parse(asker.deadlineAt) > deps.clock().getTime();
      if (existing.state === 'parked' && existing.kind === 'danger' && inDeadline) {
        assertTransition('parked', 'open', { kind: 'danger', origin: 'hook' });
        append('case.reopened', { caseId: existing.id, via: req.via }, where);
      } else if (isNew) {
        append('case.joined', { caseId: existing.id, reason: 'asker', via: req.via }, where);
      }
      const keepInput = existing.kind === 'question' || hasNoVerdict(existing);
      // The hash was checked against the stored one, so the full text may come back (spec 2.2).
      effects.after.push(() => {
        const mem = memory.of(existing.id);
        if (mem.text === null) mem.text = text;
        if (mem.input === undefined && keepInput) mem.input = req.input;
        memory.addAsker(existing.id, req.askerNonce, asker);
      });
      effects.touched.push(existing.id);
      const state = getCase(db, existing.id)?.state ?? existing.state;
      return { status: 'open', caseId: existing.id, state, joined: true };
    }
    closeTerminalOnly(req.sessionId, effects);
    const caseId = randomUUID();
    const ruleIds = verdict?.kind === 'hold' ? verdict.ruleIds : [];
    const facts = factsOf(req, session, text, ruleIds, asker.deadlineAt, alwaysAllowRefusal);
    const where = { sessionId: req.sessionId, projectId: session.projectId };
    append('case.opened', openedPayload(req, session, caseId, text, facts), where);
    effects.touched.push(caseId);
    effects.after.push(() => {
      memory.set(caseId, {
        text,
        input: req.kind === 'question' ? req.input : undefined,
        decision: null,
        askers: new Map([[req.askerNonce, asker]]),
      });
    });
    return { status: 'open', caseId, state: 'open', joined: false };
  }

  /**
   * Step 4 when the danger check failed (X4, Y1): fail closed. A new case opens parked with
   * `noVerdict`; a call whose case exists joins it. Either way nobody waits and the answer is a
   * signed park. Returns the audit reason of the path taken (Z3).
   */
  function openWithoutVerdict(
    req: OpenCaseRequest,
    session: SessionRow,
    effects: OpenEffects,
  ): { response: OpenCaseResponse; reason: string } {
    const text = displayText(req.tool, req.input);
    const existing = findCaseByKey(db, caseKeyOf(req));
    if (existing) {
      // As in the normal join: a re-send by an asker already joined appends nothing.
      if (!(memory.get(existing.id)?.askers.has(req.askerNonce) ?? false)) {
        const where = { sessionId: existing.sessionId, projectId: existing.projectId };
        append('case.joined', { caseId: existing.id, reason: 'asker', via: req.via }, where);
        const asker: Asker = {
          via: req.via,
          toolUseId: req.toolUseId,
          deadlineAt: waitUntilOf(req.deadlineAt),
          // Answered now with a park; a later poll gets "closed".
          answer: { status: 'closed' },
        };
        effects.after.push(() => {
          memory.addAsker(existing.id, req.askerNonce, asker);
        });
      }
      effects.touched.push(existing.id);
      return {
        response: {
          status: 'answered',
          caseId: existing.id,
          signed: sign(existing.id, req, parkOutput()),
        },
        reason: CHECK_FAILED_JOINED_AUDIT,
      };
    }
    closeTerminalOnly(req.sessionId, effects);
    const caseId = randomUUID();
    const facts: StoredFacts = { ...factsOf(req, session, text, [], null), ...NO_VERDICT };
    const where = { sessionId: req.sessionId, projectId: session.projectId };
    append('case.opened', openedPayload(req, session, caseId, text, facts), where);
    assertTransition('open', 'parked', { kind: 'danger', origin: 'app' });
    append('case.parked', { caseId, reason: 'classify-failed' }, where);
    effects.touched.push(caseId);
    effects.after.push(() => {
      memory.set(caseId, { text, input: req.input, decision: null, askers: new Map() });
    });
    return {
      response: { status: 'answered', caseId, signed: sign(caseId, req, parkOutput()) },
      reason: CHECK_FAILED_AUDIT,
    };
  }

  async function open(req: OpenCaseRequest, caller: Caller): Promise<OpenCaseResponse> {
    // Every hook handler scopes to the caller's own session (spec 1.2): `authorize` checks only
    // the capability.
    if (caller.capability !== 'hook' || caller.sessionId !== req.sessionId) {
      refuse(caller, 'A hook token can open cases of its own session only', 403);
    }
    const session = getSession(db, req.sessionId);
    if (!session) throw new HttpError(404, 'Unknown session');
    // The app hashes the input itself and never trusts the stated hash (spec 1.2).
    let inputHash: string;
    try {
      inputHash = hashToolInput(req.tool, req.input);
    } catch {
      refuse(caller, 'The tool input has no command text to bind');
    }
    if (inputHash !== req.inputHash) refuse(caller, 'The input hash does not match the tool input');
    if (req.commandFull !== null && req.commandFull !== shellCommand(req.tool, req.input)) {
      refuse(caller, 'The command text does not match the tool input');
    }
    // Only a danger call uses the verdict (also in lookupOnly: the hard block is step 1).
    let verdict: Verdict | null = null;
    let checkFailed = false;
    if (req.kind === 'danger') {
      try {
        verdict = await classifyCall(session, req.tool, req.input, req.cwd);
      } catch {
        checkFailed = true;
      }
    }
    let alwaysAllowRefusal: string | null = null;
    if (req.kind === 'permission' && !req.lookupOnly) {
      const rule = suggestedRuleOf(req, session);
      if (rule !== null) {
        try {
          alwaysAllowRefusal = await deps.rules.refusal(rule, {
            cwd: req.cwd,
            worktree: session.worktreePath,
            projectId: session.projectId,
          });
        } catch {
          alwaysAllowRefusal = 'Unable to verify this rule right now.';
        }
      }
    }
    const effects = newEffects();
    const path = { reason: CHECK_FAILED_NO_CASE_AUDIT };
    const outcome = store.transaction((): OpenCaseResponse | { refused: string } => {
      // Checked inside the transaction, so two opens of one key with different input cannot
      // both pass while classify runs.
      const known = findCaseByKey(db, caseKeyOf(req));
      if (known && (known.inputHash !== req.inputHash || known.cwd !== req.cwd)) {
        return { refused: 'The request does not match the stored tool input hash' };
      }
      if (req.kind === 'danger') {
        if (verdict?.kind === 'hard-block') return hardBlock(req, session, verdict, effects);
        const early = checkOrder(orderContext, req, effects, { useReleases: !checkFailed });
        // A retry passed on the release: the decision reached the session (C2, X4).
        for (const caseId of effects.claimed) {
          const claimed = getCase(db, caseId);
          if (claimed) deliveredToAsker(claimed, effects);
        }
        if (early) {
          path.reason = CHECK_FAILED_RETRY_AUDIT;
          return early;
        }
      }
      if (req.lookupOnly) return { status: 'none' };
      if (checkFailed) {
        const result = openWithoutVerdict(req, session, effects);
        path.reason = result.reason;
        return result.response;
      }
      return openOrJoin(req, session, verdict, alwaysAllowRefusal, effects);
    });
    if (checkFailed && !('refused' in outcome)) effects.audits.push(audit(caller, path.reason));
    settle(effects);
    if ('refused' in outcome) refuse(caller, outcome.refused);
    return outcome;
  }

  function importParked(records: readonly ParkRecord[]): void {
    const effects = newEffects();
    store.transaction(() => {
      for (const r of records) {
        const session = getSession(db, r.sessionId);
        // A record of a removed session has no card to go on.
        if (!session) continue;
        const caseId = `${SPOOL_CASE_PREFIX}${r.id}`;
        const key = caseKeyString({
          sessionId: r.sessionId,
          kind: 'danger',
          toolUseId: r.toolUseId,
          inputHash: r.inputHash,
          cwd: r.cwd,
          askerNonce: `park:${r.id}`,
        });
        if (getCase(db, caseId) || findCaseByKey(db, key)) continue;
        const text = capParkCommand(redact(r.commandRedacted));
        const payload: CaseOpenedPayload = {
          caseId,
          sessionId: r.sessionId,
          projectId: session.projectId,
          kind: 'danger',
          key,
          toolName: r.tool,
          toolUseId: r.toolUseId,
          inputHash: r.inputHash,
          cwd: r.cwd,
          redactedText: text,
          facts: {
            title: titleOf('danger', r.tool, null),
            description: null,
            ruleIds: [...r.ruleIds],
            category: null,
            outsideWorktree: false,
            hiddenCharCount: showHidden(text).count,
            questions: null,
            suggestedRule: null,
            // The record does not carry the flags (spec 3.5 stored form).
            shellFlags: null,
            waitUntil: null,
            ...(r.reason === 'classify-failed' ? NO_VERDICT : {}),
          },
          counted: true,
          state: 'parked',
          origin: 'spool',
        };
        append(
          'case.opened',
          payload,
          { sessionId: r.sessionId, projectId: session.projectId },
          `case.opened:${caseId}`,
        );
        effects.touched.push(caseId);
      }
    });
    settle(effects);
  }

  /** X4: an allow on a case whose danger check failed runs the check again first. */
  async function recheck(row: CaseRow): Promise<void> {
    const input = memory.get(row.id)?.input;
    const session = getSession(db, row.sessionId);
    if (input === undefined || !session || row.toolName === null) {
      throw new HttpError(409, CHECK_FAILED_MESSAGE);
    }
    let verdict: Verdict;
    try {
      verdict = await classifyCall(session, row.toolName, input, row.cwd);
    } catch {
      throw new HttpError(409, CHECK_FAILED_MESSAGE);
    }
    if (verdict.kind === 'hard-block' || (row.kind === 'auto-block' && verdict.kind === 'hold')) {
      throw new HttpError(409, CHECK_FAILED_MESSAGE);
    }
  }

  function isSameDecidedDecision(row: CaseRow, decision: Decision): boolean {
    if (row.decision?.kind !== decision.kind) return false;
    if (decision.kind !== 'allow-always') return true;
    const stored = memory.get(row.id)?.decision ?? decisionOfRow(row, db);
    return stored?.kind === 'allow-always' && stored.rule === decision.rule;
  }

  async function decide(
    caseId: string,
    input: { decision: Decision; holdMs: number | null },
  ): Promise<CaseView> {
    const { decision, holdMs } = input;
    const before = getCase(db, caseId);
    if (!before) throw new HttpError(404, 'Unknown case');
    const facts = before.facts as StoredFacts;
    if (isTerminalOnly(before) || isTextQuestion(before)) {
      throw new HttpError(422, 'Answer this prompt in the terminal', 'decision');
    }
    if (decision.kind === 'allow-always' && before.kind !== 'permission') {
      throw new HttpError(422, 'Only a permission case can be always allowed', 'decision');
    }
    if (before.kind === 'auto-block' && decision.kind === 'allow' && facts.allowRefused != null) {
      throw new HttpError(422, facts.allowRefused, 'decision');
    }
    if (decision.kind === 'answer' && before.kind !== 'question') {
      throw new HttpError(422, 'Only a question takes an answer', 'decision');
    }
    if (
      decision.kind === 'dismiss' &&
      before.kind !== 'auto-block' &&
      before.kind !== 'auto-paused'
    ) {
      throw new HttpError(422, 'Only an auto mode card can be dismissed', 'decision');
    }
    // A card offers only what some path delivers (C11).
    if (!OFFERED[before.kind].has(decision.kind)) {
      throw new HttpError(422, 'This card does not offer that decision', 'decision');
    }
    const dangerAllow = before.kind === 'danger' && decision.kind === 'allow';
    if (dangerAllow && (holdMs === null || holdMs < HOLD_MS)) {
      throw new HttpError(422, HOLD_MESSAGE, 'holdMs');
    }
    // The same decision again is a no-op: no second check either (C15).
    if (before.state === 'decided' && isSameDecidedDecision(before, decision)) {
      if (!newHoldOf(before, decision)) return view(caseId);
    }
    if (decision.kind === 'allow-always') {
      const session = getSession(db, before.sessionId);
      const reason = await deps.rules.refusal(decision.rule, {
        cwd: before.cwd,
        worktree: session?.worktreePath ?? before.cwd,
        projectId: before.projectId ?? session?.projectId ?? '',
      });
      if (reason !== null) throw new HttpError(422, reason, 'decision');
    }
    // Whatever the case went through since, an allow without a verdict checks again (Z4).
    if (
      (dangerAllow || (before.kind === 'auto-block' && decision.kind === 'allow')) &&
      hasNoVerdict(before)
    ) {
      await recheck(before);
    }
    const effects = newEffects();
    store.transaction(() => {
      decideNow(caseId, decision, holdMs, effects);
    });
    settle(effects);
    return view(caseId);
  }

  function view(caseId: string): CaseView {
    const v = get(caseId);
    if (!v) throw new HttpError(404, 'Unknown case');
    return v;
  }

  /**
   * True when an allow on a decided danger case is a new hold: its release expired unused
   * (ruling C4). A used release ran its command already.
   */
  function newHoldOf(row: CaseRow, decision: Decision): boolean {
    if (row.kind !== 'danger' || decision.kind !== 'allow' || row.decision?.kind !== 'allow') {
      return false;
    }
    const release = releases.latestOfCase(row.id);
    return (
      release !== undefined && release.usedBy === null && isReleaseExpired(release, deps.clock())
    );
  }

  /**
   * The compare-and-set of a decision (spec 4.2): read, check the transition, log. Inside a
   * transaction; delivery is queued only after the commit (logged before delivered).
   */
  function decideNow(
    caseId: string,
    decision: Decision,
    holdMs: number | null,
    effects: OpenEffects,
  ): void {
    const row = getCase(db, caseId);
    if (!row) throw new HttpError(404, 'Unknown case');
    const dangerAllow = row.kind === 'danger' && decision.kind === 'allow';
    if (row.state === 'decided') {
      // A new hold after an expired, unused release is `decided → decided` (ruling C4). A
      // release that was used ran its command already: the same allow is a no-op then.
      if (!newHoldOf(row, decision)) {
        if (isSameDecidedDecision(row, decision)) return;
        throw new HttpError(409, 'This case is already decided');
      }
    }
    assertTransition(row.state, 'decided', { kind: row.kind, origin: 'app' });
    // Who delivers (spec 1.5): the asker of an open case; the PTY for an auto-block allow, a
    // parked danger case, and a danger case no asker waits for (a new hold, an asker past its
    // deadline before the sweep parked it, an open case after a restart before its asker
    // rejoined: X7, C6).
    const viaPty =
      row.kind === 'auto-block'
        ? decision.kind === 'allow'
        : row.kind === 'danger' && (row.state === 'parked' || !askerWaits(caseId));
    const where = { sessionId: row.sessionId, projectId: row.projectId };
    let ruleId: string | undefined;
    if (decision.kind === 'allow-always') {
      const projectId = row.projectId ?? getSession(db, row.sessionId)?.projectId ?? '';
      ruleId = deps.rules.add(projectId, decision.rule, caseId).id;
    }
    append(
      'case.decided',
      { caseId, decision: decisionPayload(decision, ruleId), holdMs },
      where,
      decision.kind === 'deny' ? denyEventId(caseId) : undefined,
    );
    if (dangerAllow) {
      // The release clock starts now while an asker waits, at the confirmed PTY delivery
      // otherwise (spec 1.4, 1.5).
      releases.create(
        {
          caseId,
          sessionId: row.sessionId,
          projectId: row.projectId,
          inputHash: row.inputHash,
          cwd: row.cwd,
        },
        viaPty ? null : releases.expiryFrom(deps.clock()),
      );
    }
    effects.after.push(() => {
      memory.of(caseId).decision = decision;
      notDelivered.delete(caseId);
      if (viaPty) enqueueTurn(caseId, decision);
      else if (decision.kind !== 'dismiss') awaiting.add(caseId);
    });
    effects.touched.push(caseId);
  }

  async function sendAgain(caseId: string, holdMs: number | null): Promise<CaseView> {
    const row = getCase(db, caseId);
    if (!row) throw new HttpError(404, 'Unknown case');
    // Send again on a danger card is Hold again: it needs the hold (ruling C3).
    if (row.kind === 'danger' && (holdMs === null || holdMs < HOLD_MS)) {
      throw new HttpError(422, HOLD_MESSAGE, 'holdMs');
    }
    // Only a delivery a restart dropped is sent again; anything else answers with the view.
    if (row.state === 'decided' && deliveryStateOf(row) === 'not-delivered-restart') {
      const decision = memory.get(caseId)?.decision ?? decisionOfRow(row, db);
      if (row.kind === 'danger' && decision?.kind === 'allow') {
        return decide(caseId, { decision, holdMs });
      }
      if (decision !== null) {
        enqueueTurn(caseId, decision);
        settle({ ...newEffects(), touched: [caseId] });
      }
    }
    const v = get(caseId);
    if (!v) throw new HttpError(404, 'Unknown case');
    return v;
  }

  function confirmDelivery(sessionId: string, promptSha256: string): string | null {
    const caseId = deps.pty.onPromptSubmitted(sessionId, promptSha256);
    if (caseId === null) return null;
    const effects = newEffects();
    store.transaction(() => {
      const row = getCase(db, caseId);
      // A retry that passed on the release logged the delivery already (C2, X4).
      if (!row || row.state !== 'decided' || deliveredForLatest(row)) return;
      const release = releases.latestOfCase(caseId);
      const startsClock =
        release !== undefined && release.state === 'created' && release.expiresAt === null;
      append(
        'case.delivered',
        {
          caseId,
          via: 'pty',
          promptSha256,
          releaseExpiresAt: startsClock ? releases.expiryFrom(deps.clock()) : null,
        },
        { sessionId: row.sessionId, projectId: row.projectId },
      );
      effects.touched.push(caseId);
    });
    awaiting.delete(caseId);
    notDelivered.delete(caseId);
    settle(effects);
    return caseId;
  }

  /**
   * The poll answer now; claims the release of a danger allow for the asker's call. A final
   * answer is kept with the asker until its deadline, so a repeated poll after a lost response
   * gets the same answer and claims nothing twice.
   */
  function answerNow(
    caseId: string,
    q: { sessionId: string; nonce: string },
    effects: OpenEffects,
  ): AnswerPollResponse | 'unknown' {
    const row = getCase(db, caseId);
    if (!row || row.sessionId !== q.sessionId) return 'unknown';
    const mem = memory.get(caseId);
    const asker = mem?.askers.get(q.nonce);
    if (!mem || !asker) return 'unknown';
    if (asker.answer !== undefined) return asker.answer;
    if (row.state === 'open') return { status: 'pending' };
    const answer = finalAnswer(caseId, row, mem, asker, q, effects);
    effects.after.push(() => {
      asker.answer = answer;
    });
    effects.touched.push(caseId);
    return answer;
  }

  function finalAnswer(
    caseId: string,
    row: CaseRow,
    mem: CaseMemory,
    asker: Asker,
    q: { sessionId: string; nonce: string },
    effects: OpenEffects,
  ): AnswerPollResponse {
    if (row.state !== 'decided') return { status: 'closed' };
    // The terminal answered first: the request is gone, so the decision is not delivered.
    if (notDelivered.get(caseId) === 'not-delivered-terminal') return { status: 'closed' };
    const decision = mem.decision ?? decisionOfRow(row, db);
    if (decision === null || decision.kind === 'dismiss') return { status: 'closed' };
    if (row.kind === 'danger' && decision.kind === 'allow') {
      // Only a release passes a held call: this case's own, bound to this call's tool_use_id.
      if (asker.toolUseId === null) return { status: 'closed' };
      if (!spoolTextMatches(row, mem.text)) {
        effects.audits.push({
          route: 'GET /v1/cases/:id/answer',
          presented: 'hook',
          sessionId: q.sessionId,
          reason: 'The parked record text does not match the call; its release is not used',
        });
        return { status: 'closed' };
      }
      const release = releases.findOfCase(caseId, { ...row, toolUseId: asker.toolUseId });
      if (!release) return { status: 'closed' };
      releases.claim(release, asker.toolUseId, asker.via);
    }
    const bound = {
      askerNonce: q.nonce,
      sessionId: row.sessionId,
      inputHash: row.inputHash,
      cwd: row.cwd,
    };
    const signed = sign(caseId, bound, answerOutput(row.kind, mem.input, decision));
    deliveredToAsker(row, effects);
    return { status: 'answered', signed };
  }

  async function poll(
    caseId: string,
    q: { sessionId: string; nonce: string; waitSeconds: number },
    abort: AbortSignal,
  ): Promise<AnswerPollResponse | 'unknown'> {
    const waitMs = Math.min(Math.max(q.waitSeconds, 0), POLL_S) * 1000;
    const until = Date.now() + waitMs;
    // A function, so the check after the await reads the signal again.
    const gone = (): boolean => abort.aborted;
    for (;;) {
      const effects = newEffects();
      const answer = store.transaction(() => answerNow(caseId, q, effects));
      settle(effects);
      if (answer === 'unknown' || answer.status !== 'pending') return answer;
      const left = until - Date.now();
      if (left <= 0 || gone()) return answer;
      await answerWait.wait(caseId, left, abort);
      // The client is gone: no second look, no claim on its behalf.
      if (gone()) return answer;
    }
  }

  /** Signal 4 of spec 4.2: a danger call finished without a release used by its id. */
  function ranWithoutHold(
    row: CaseRow,
    toolUseId: string | undefined,
    effects: OpenEffects,
    notices: NoticeView[],
  ): void {
    if (toolUseId === undefined || row.toolUseId !== toolUseId) return;
    if (releaseUsedBy(db, row.sessionId, toolUseId)) return;
    // One entry per call, however often its PostToolUse arrives.
    const id = `integrity.changed:${row.id}:${toolUseId}`;
    if (store.has(id)) return;
    const where = { sessionId: row.sessionId, projectId: row.projectId };
    append(
      'integrity.changed',
      { kind: 'ran-without-hold', caseId: row.id, sessionId: row.sessionId, toolUseId },
      where,
      id,
    );
    notices.push({
      id,
      kind: 'integrity',
      at: deps.clock().toISOString(),
      text: RAN_WITHOUT_HOLD_TEXT,
    });
    effects.touched.push(row.id);
  }

  /**
   * A close signal after a decision that has not reached the session (spec 4.2): the decision
   * stays, its delivery is dropped ("Not delivered: the terminal answered first"). A PTY turn
   * waits for idle anyway, so only the session going away drops it. A danger decision whose
   * asker left before pickup goes through the PTY instead, as after a park (C6); its release
   * keeps the expiry it got at the decision.
   */
  function beatDelivery(row: CaseRow, s: CaseSignal, effects: OpenEffects): void {
    const gone = s.kind === 'session-gone' && (s.origin === 'app' || row.kind !== 'danger');
    let beaten: boolean;
    if (deps.pty.isPending(row.id)) beaten = gone;
    else if (!askerWaits(row.id)) beaten = false;
    else if (row.kind === 'danger') {
      if (!gone && ASKER_GONE.has(s.kind)) {
        const decision = memory.get(row.id)?.decision ?? decisionOfRow(row, db);
        if (decision !== null) {
          effects.after.push(() => {
            // The asker is gone, as at a park: a Send again later goes through the PTY too.
            for (const asker of memory.get(row.id)?.askers.values() ?? []) {
              if (asker.answer === undefined) asker.answer = { status: 'closed' };
            }
            enqueueTurn(row.id, decision);
          });
          effects.touched.push(row.id);
        }
        return;
      }
      beaten = gone;
    } else beaten = s.kind !== 'idle-without-stop';
    if (!beaten) return;
    effects.after.push(() => {
      notDelivered.set(row.id, 'not-delivered-terminal');
      awaiting.delete(row.id);
      deps.pty.drop(row.id);
    });
    effects.touched.push(row.id);
  }

  /** One signal on one case. Inside a transaction. */
  function applySignal(
    row: CaseRow,
    s: CaseSignal,
    effects: OpenEffects,
    notices: NoticeView[],
  ): void {
    if (row.state === 'decided') {
      if (row.kind === 'danger' && s.kind === 'tool-finished') {
        ranWithoutHold(row, s.toolUseId, effects, notices);
      }
      if (awaiting.has(row.id)) beatDelivery(row, s, effects);
      return;
    }
    if (row.kind === 'danger') {
      // A danger case closes only when the app sees the session go; a gone asker parks it;
      // the command running without a hold is reported, never a close (spec 1.2, 4.2).
      if (s.kind === 'session-gone') {
        if (s.origin === 'app') close(row, s.kind, s.origin, effects);
      } else if (s.kind === 'tool-finished') {
        ranWithoutHold(row, s.toolUseId, effects, notices);
      } else if (ASKER_GONE.has(s.kind) && row.state === 'open') {
        park(row, 'asker-gone', effects);
      }
      return;
    }
    // `idle-without-stop` is the Esc of a danger hold; for other kinds `agents` leaving
    // `blocked / waiting` arrives as `terminal-answer`.
    if (row.state !== 'open' || s.kind === 'idle-without-stop') return;
    if (row.kind === 'auto-block' && s.kind === 'turn-stopped' && !row.counted) {
      append(
        'case.joined',
        { caseId: row.id, reason: 'turn-stop', via: 'app' },
        { sessionId: row.sessionId, projectId: row.projectId },
      );
      effects.touched.push(row.id);
      return;
    }
    close(row, s.kind, s.origin, effects);
  }

  function signal(s: CaseSignal): void {
    const effects = newEffects();
    const notices: NoticeView[] = [];
    store.transaction(() => {
      const rows = new Map<string, CaseRow>();
      for (const row of listCases(db, { sessionId: s.sessionId, states: ['open', 'parked'] })) {
        rows.set(row.id, row);
      }
      for (const caseId of awaiting) {
        const row = getCase(db, caseId);
        if (row?.sessionId === s.sessionId && row.state === 'decided') rows.set(caseId, row);
      }
      if (s.kind === 'tool-finished' && s.toolUseId !== undefined) {
        const key = caseKeyString({
          sessionId: s.sessionId,
          kind: 'danger',
          toolUseId: s.toolUseId,
          inputHash: '',
          cwd: '',
        });
        const row = findCaseByKey(db, key);
        if (row?.state === 'decided') rows.set(row.id, row);
      }
      for (const row of rows.values()) {
        if (signalMatches(row, s)) applySignal(row, s, effects, notices);
      }
      // The session is gone: its releases end with it (spec 1.4).
      if (s.kind === 'session-gone' && s.origin === 'app') {
        effects.touched.push(...releases.expireAll({ sessionId: s.sessionId }, 'session-gone'));
        // Nothing reaches a gone session any more: its delivery marks are no longer needed
        // (PR 59 C12). Runs after the marks above, so none of this session is left behind.
        effects.after.push(() => {
          for (const caseId of [...notDelivered.keys()]) {
            if (getCase(db, caseId)?.sessionId === s.sessionId) notDelivered.delete(caseId);
          }
        });
        effects.touched.push(
          ...[...notDelivered.keys()].filter(
            (caseId) => getCase(db, caseId)?.sessionId === s.sessionId,
          ),
        );
      }
    });
    settle(effects);
    for (const notice of notices) publish({ v: 1, kind: 'notice', notice });
  }

  /** When the last asker of a case stops waiting: the latest deadline it knows of. */
  function deadlineOf(row: CaseRow): number | null {
    const deadlines = [...(memory.get(row.id)?.askers.values() ?? [])].map((a) =>
      Date.parse(a.deadlineAt),
    );
    if (row.facts.waitUntil !== null) deadlines.push(Date.parse(row.facts.waitUntil));
    const valid = deadlines.filter((d) => !Number.isNaN(d));
    return valid.length === 0 ? null : Math.max(...valid);
  }

  function sweep(): void {
    const now = deps.clock();
    const effects = newEffects();
    const rejoinOver = rejoin !== null && now.getTime() >= rejoin.until;
    store.transaction(() => {
      // An open danger case parks once its last asker's deadline passed (spec 1.1).
      for (const row of listCases(db, { kinds: ['danger'], states: ['open'] })) {
        const deadline = deadlineOf(row);
        if (deadline !== null && deadline <= now.getTime()) park(row, 'deadline', effects);
      }
      const due = releases.expireDue();
      effects.touched.push(...due);
      // A turn still queued for a release that just ran out would ask for a retry that no
      // longer passes (X14, R5): it is dropped, and the card offers Send again.
      for (const caseId of due) {
        if (deps.pty.stage(caseId) !== 'queued') continue;
        if (releases.latestOfCase(caseId)?.state !== 'expired') continue;
        effects.after.push(() => {
          deps.pty.drop(caseId, { queuedOnly: true });
          notDelivered.set(caseId, 'not-delivered-restart');
          awaiting.delete(caseId);
        });
      }
      // After a restart: an open case whose asker did not re-send within REJOIN_S of ready.
      if (rejoinOver && rejoin !== null) {
        for (const caseId of rejoin.caseIds) {
          const row = getCase(db, caseId);
          if (row?.state !== 'open' || (memory.get(caseId)?.askers.size ?? 0) > 0) continue;
          if (row.kind === 'danger') park(row, 'restart', effects);
          else close(row, 'restart', 'app', effects);
        }
      }
    });
    if (rejoinOver) rejoin = null;
    settle(effects);
    memory.pruneAll((caseId) => getCase(db, caseId)?.state, now);
    // A decision nobody will pick up any more (its askers are past their deadline) no longer
    // waits for delivery.
    for (const caseId of awaiting) {
      if (!deps.pty.isPending(caseId) && !askerWaits(caseId)) awaiting.delete(caseId);
    }
    dropUnconfirmed(deps.pty.tick());
  }

  /**
   * Typed turns whose UserPromptSubmit did not come within the confirm window (C1, X3): the
   * session's lane is free again, a release waiting for that delivery ends, and the card offers
   * Send again. `ttl` is the closest expiry reason: the confirm window is the PTY path's TTL.
   */
  function dropUnconfirmed(caseIds: readonly string[]): void {
    if (caseIds.length === 0) return;
    const effects = newEffects();
    store.transaction(() => {
      for (const caseId of caseIds) {
        const row = getCase(db, caseId);
        if (!row || row.state !== 'decided' || deliveredForLatest(row)) continue;
        const release = releases.latestOfCase(caseId);
        if (release !== undefined && release.expiresAt === null) releases.expire(release, 'ttl');
        effects.touched.push(caseId);
        effects.after.push(() => {
          notDelivered.set(caseId, 'not-delivered-restart');
          awaiting.delete(caseId);
        });
      }
    });
    settle(effects);
  }

  /**
   * A resumed session ends its releases, and a turn not confirmed yet is never typed into it:
   * the conversation may have moved on (spec 1.5, X5, C7). The card offers Send again.
   */
  function onSessionResumed(sessionId: string): void {
    const effects = newEffects();
    effects.touched.push(
      ...store.transaction(() => releases.expireAll({ sessionId }, 'session-resume')),
    );
    for (const caseId of [...awaiting]) {
      if (!deps.pty.isPending(caseId) || getCase(db, caseId)?.sessionId !== sessionId) continue;
      deps.pty.drop(caseId);
      notDelivered.set(caseId, 'not-delivered-restart');
      awaiting.delete(caseId);
      effects.touched.push(caseId);
    }
    settle(effects);
  }

  function reopenAfterRestart(): void {
    // Every release of the last run ends with the app (spec 1.4, 2.2).
    const effects = newEffects();
    effects.touched.push(...store.transaction(() => releases.expireAll({}, 'restart')));
    // A PTY turn still waiting is never typed on its own: the session may have moved on
    // (spec 1.5). The card offers "Send again".
    for (const row of listCases(db, { kinds: ['danger', 'auto-block'], states: ['decided'] })) {
      if (deliveredForLatest(row) || !deliversByPty(row)) continue;
      notDelivered.set(row.id, 'not-delivered-restart');
      effects.touched.push(row.id);
    }
    // Askers keep polling and re-send their request; the timer starts at ready (spec 1.1).
    // Derived waiting cases (terminal-only, text question) have no asker to rejoin.
    rejoin = {
      until: deps.clock().getTime() + REJOIN_S * 1000,
      caseIds: listCases(db, {
        kinds: ['danger', 'permission', 'question'],
        states: ['open'],
      })
        .filter(
          (row) =>
            !isTerminalOnly(row) &&
            !(isTextQuestion(row) && (row.toolUseId?.startsWith('stop:') ?? false)),
        )
        .map((row) => row.id),
    };
    settle(effects);
  }

  function safeInputHash(toolName: string | null, input: unknown): string {
    if (toolName !== null && input != null) {
      try {
        return hashToolInput(toolName, input);
      } catch {
        return sha256Hex(JSON.stringify(input));
      }
    }
    return sha256Hex('');
  }

  async function openDerived(r: DerivedCaseRequest): Promise<CaseView | null> {
    const session = getSession(db, r.sessionId);
    if (!session) return null;
    const cwd = r.cwd ?? session.worktreePath;
    const inputHash = safeInputHash(r.toolName, r.input);
    const keyOf = (kind: CaseKind) =>
      caseKeyString({ sessionId: r.sessionId, kind, toolUseId: r.derivedId, inputHash, cwd });

    const existing =
      findCaseByKey(db, keyOf(r.kind)) ??
      (r.kind === 'auto-block' ? findCaseByKey(db, keyOf('danger')) : undefined);
    if (existing) return get(existing.id) ?? null;

    let verdict: Verdict | null = null;
    let classifyFailed = false;
    if (r.kind === 'auto-block' && r.toolName !== null && r.input != null) {
      try {
        verdict = await classifyCall(session, r.toolName, r.input, cwd);
      } catch {
        classifyFailed = true;
      }
    }

    const effects = newEffects();
    const openedId = store.transaction((): string | null => {
      const s = getSession(db, r.sessionId);
      if (!s) return null;
      const again =
        findCaseByKey(db, keyOf(r.kind)) ??
        (r.kind === 'auto-block' ? findCaseByKey(db, keyOf('danger')) : undefined);
      if (again) return again.id;
      const isWaitingDerived =
        (r.kind === 'question' && (r.facts.questions ?? null) === null) ||
        (r.kind === 'permission' && (r.terminalOnly === true || r.facts.terminalOnly === true));
      if (
        isWaitingDerived &&
        listCases(db, {
          sessionId: r.sessionId,
          kinds: ['permission', 'question', 'danger'],
          states: ['open'],
        }).length > 0
      ) {
        return null;
      }

      const text = r.toolName !== null && r.input != null ? displayText(r.toolName, r.input) : null;
      const redactedText = text === null ? null : capParkCommand(redact(text));
      const hiddenCharCount = text === null ? 0 : showHidden(text).count;
      const flags = r.toolName !== null && r.input != null ? shellFlags(r.toolName, r.input) : null;
      const where = { sessionId: r.sessionId, projectId: s.projectId };
      const caseId = randomUUID();

      if (r.kind === 'auto-block' && verdict?.kind === 'hold' && r.toolName !== null) {
        const facts: StoredFacts = {
          title: titleOf('danger', r.toolName, null),
          description: null,
          ruleIds: [...verdict.ruleIds],
          category: null,
          outsideWorktree: r.facts.outsideWorktree ?? false,
          hiddenCharCount,
          questions: null,
          suggestedRule: null,
          shellFlags: flags,
          waitUntil: null,
          openedParked: true,
        };
        append(
          'case.opened',
          {
            caseId,
            sessionId: r.sessionId,
            projectId: s.projectId,
            kind: 'danger',
            key: keyOf('danger'),
            toolName: r.toolName,
            toolUseId: r.derivedId,
            inputHash,
            cwd,
            redactedText,
            facts,
            counted: true,
            state: 'parked',
            origin: 'derived',
          },
          where,
        );
        effects.after.push(() => {
          memory.set(caseId, { text, input: undefined, decision: null, askers: new Map() });
        });
        effects.touched.push(caseId);
        return caseId;
      }

      const hardBlockReason = verdict?.kind === 'hard-block' ? redact(verdict.reason) : null;
      const terminalOnly = r.terminalOnly === true || r.facts.terminalOnly === true;
      const rawTitle =
        r.facts.title ??
        (r.kind === 'question'
          ? 'Question'
          : terminalOnly
            ? 'Waiting in the terminal'
            : r.kind === 'auto-block'
              ? 'Blocked by auto mode'
              : r.kind);
      const rawDescription = r.facts.description ?? hardBlockReason;
      const rawCategory = r.facts.category ?? null;
      const facts: StoredFacts = {
        title: redact(rawTitle),
        description:
          rawDescription === null ? null : capText(redact(rawDescription), DESCRIPTION_MAX),
        ruleIds: verdict?.kind === 'hard-block' ? [verdict.ruleId] : [...(r.facts.ruleIds ?? [])],
        category: rawCategory === null ? null : redact(rawCategory),
        outsideWorktree: r.facts.outsideWorktree ?? false,
        hiddenCharCount,
        questions: r.facts.questions ?? null,
        suggestedRule: null,
        shellFlags: flags,
        waitUntil: null,
        ...(terminalOnly ? { terminalOnly: true } : {}),
        ...(r.facts.stall !== undefined ? { stall: r.facts.stall } : {}),
        ...(r.facts.pauseLimits !== undefined ? { pauseLimits: r.facts.pauseLimits } : {}),
        ...(hardBlockReason !== null ? { allowRefused: hardBlockReason } : {}),
        ...(classifyFailed ? NO_VERDICT : {}),
      };

      append(
        'case.opened',
        {
          caseId,
          sessionId: r.sessionId,
          projectId: s.projectId,
          kind: r.kind,
          key: keyOf(r.kind),
          toolName: r.toolName,
          toolUseId: r.derivedId,
          inputHash,
          cwd,
          redactedText,
          facts,
          counted: r.counted,
          state: 'open',
          origin: 'derived',
        },
        where,
      );
      effects.after.push(() => {
        memory.set(caseId, {
          text,
          input: classifyFailed ? r.input : undefined,
          decision: null,
          ...(r.lastAssistantMessage !== undefined
            ? { lastAssistantMessage: r.lastAssistantMessage }
            : {}),
          askers: new Map(),
        });
      });
      effects.touched.push(caseId);
      return caseId;
    });
    settle(effects);
    return openedId === null ? null : (get(openedId) ?? null);
  }

  function closeDerived(sessionId: string, kind: CaseKind, reason: string): void {
    const signal = asCloseSignal(reason);
    const effects = newEffects();
    store.transaction(() => {
      for (const row of listCases(db, { sessionId, kinds: [kind], states: ['open'] })) {
        close(row, signal, 'app', effects);
      }
    });
    settle(effects);
  }

  function count(): NeedsYouCount {
    if (!deps.ready()) return { known: false, count: 0 };
    const n = listCases(db, { states: ['open', 'parked'] }).filter(
      (r) => r.kind !== 'auto-paused' && r.counted,
    ).length;
    return { known: true, count: n };
  }

  function inbox(): InboxView {
    const live = listCases(db, { states: ['open', 'parked'] })
      .map((r) => caseView(viewContext, r))
      .sort(
        (a, b) =>
          CASE_RANK[a.kind] - CASE_RANK[b.kind] ||
          cmpText(a.openedAt, b.openedAt) ||
          cmpText(a.id, b.id),
      );
    const needsYou = live.filter((c) => c.kind !== 'auto-paused' && c.counted);
    const fyi = live.filter((c) => c.kind === 'auto-paused' || !c.counted);
    const closedAtOf = (r: CaseRow): string =>
      (r.state === 'decided' ? r.decidedAt : r.updatedAt) ?? '';
    const recent = listCases(db, { states: ['decided', 'closed-elsewhere'] })
      .sort((a, b) => cmpText(closedAtOf(b), closedAtOf(a)) || cmpText(a.id, b.id))
      .slice(0, FINAL_CASES_KEPT)
      .map((r) => caseView(viewContext, r));
    const notices = db
      .prepare<[], { id: string; at: string; payload: string }>(
        `SELECT id, at, payload FROM events WHERE type = 'integrity.changed'
           ORDER BY seq DESC LIMIT 50`,
      )
      .all()
      .map(noticeFromEvent);
    return { ready: deps.ready(), count: count(), needsYou, fyi, recent, notices };
  }

  return {
    open,
    poll,
    decide,
    sendAgain,
    signal,
    confirmDelivery,
    openDerived,
    closeDerived,
    importParked,
    reopenAfterRestart,
    onSessionResumed,
    sweep,
    count,
    inbox,
    get,
    onChange: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
