// The shared state and the building blocks of the case service: the log append, signing,
// settle after a commit, delivery marks, park and close. The service modules build on it.
import { randomUUID } from 'node:crypto';
import type { CaseView, DeliveryState, NeedsYouCount, StreamMessage } from '../../shared/api-types';
import type { CaseKind, ClassifyInput, CloseSignal, Decision, Verdict } from '../../shared/cases';
import type { CaseParkedPayload } from '../../shared/events';
import { SIGNATURE_TTL_S } from '../../shared/signed-types';
import { HttpError } from '../api/router';
import { getCase, listCases, type CaseRow, type SessionRow } from '../store/projections';
import { createAnswerWait } from './answer-wait';
import { createCaseMemories } from './case-memory';
import { caseView } from './case-view';
import { SPOOL_CASE_PREFIX, type CheckOrderContext, type OpenEffects } from './check-order';
import { ptyMessage } from './pty-message';
import { createReleases } from './releases';
import { assertTransition } from './transitions';
import type {
  AppendEvent,
  CaseCall,
  CaseChangeMeta,
  CaseServiceDeps,
  RemovalEffects,
  SessionCases,
  SignAnswer,
  StoredFacts,
} from './types';
import { deliveredForLatest, RULE_UNVERIFIED, withClassifyTimeout } from './case-service-helpers';
import type { BlastResult } from '../danger/blast';

/** The answer of a wave-1 route or function whose lane has not built it yet. */
const NOT_BUILT = 'Not built yet';

export function createCaseCore(deps: CaseServiceDeps) {
  const { store } = deps;
  const db = store.db;
  const releases = createReleases({ store, clock: deps.clock });
  const memory = createCaseMemories();
  const listeners = new Set<(c: CaseView, meta: CaseChangeMeta) => void>();
  const answerWait = createAnswerWait();
  /**
   * Decisions of this app run that have not reached the session yet (an asker still to poll,
   * or a PTY turn still to type or confirm). A close signal that beats them marks them.
   */
  const awaiting = new Set<string>();
  /** Deliveries that will not happen: the terminal answered first, or a restart dropped them. */
  const notDelivered = new Map<string, 'not-delivered-terminal' | 'not-delivered-restart'>();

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

  function notifyCase(caseId: string): CaseView | undefined {
    const v = get(caseId);
    if (!v) return undefined;
    publish({ v: 1, kind: 'case', case: v });
    // M3 wave 1: `live` is set by Task 1.6; until then every change reads as not live.
    const meta: CaseChangeMeta = { live: false };
    for (const fn of listeners) {
      try {
        fn(v, meta);
      } catch {
        // A failing listener must not stop the others or the asker's answer.
      }
    }
    return v;
  }

  function applyBlast(caseId: string, result: BlastResult): void {
    try {
      if (!db.open) return;
      const row = getCase(db, caseId);
      const mem = memory.get(caseId);
      if (!row || (row.state !== 'open' && row.state !== 'parked') || !mem || mem.text === null) {
        return;
      }
      mem.blast = result;
      notifyCase(caseId);
    } catch {
      // Shutdown or store close raced an in-flight blast calculation; ignore safely.
    }
  }

  function scheduleBlast(
    caseId: string,
    call: ClassifyInput & { sessionId: string },
    kind: CaseKind = 'danger',
  ): void {
    const mem = memory.get(caseId);
    if (kind !== 'danger' || deps.computeBlast === undefined || !mem || mem.blast !== undefined) {
      return;
    }
    mem.blast = 'pending';
    const commandShown = mem.text ?? '';
    void deps
      .computeBlast(call)
      .then((result) => {
        applyBlast(caseId, result);
      })
      .catch(() => {
        applyBlast(caseId, {
          summary: null,
          lines: [],
          labels: [],
          commandShown,
          hiddenNote: null,
          whyMissing: 'Blast radius could not be computed.',
        });
      });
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
      notifyCase(caseId);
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

  /**
   * Queues the PTY turn of a decision; call after the commit. Throws for an auto-block allow
   * without command text (A1): every caller refuses that first (`decide`, `sendAgain`).
   */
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

  /**
   * The refusal of an always-allow rule, bounded like a classify call (C6). A check that hangs or
   * fails gives the static RULE_UNVERIFIED reason; its error text may hold the command (S4).
   */
  async function ruleRefusal(
    rule: string,
    ctx: { cwd: string; worktree: string; projectId: string; fullCommand?: string },
  ): Promise<string | null> {
    try {
      return await withClassifyTimeout(deps.rules.refusal(rule, ctx));
    } catch {
      return RULE_UNVERIFIED;
    }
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
        sessionId: session.id,
      }),
    );
  }

  function view(caseId: string): CaseView {
    const v = get(caseId);
    if (!v) throw new HttpError(404, 'Unknown case');
    return v;
  }

  function count(): NeedsYouCount {
    if (!deps.ready()) return { known: false, count: 0 };
    const n = listCases(db, { states: ['open', 'parked'] }).filter(
      (r) => r.kind !== 'auto-paused' && r.counted,
    ).length;
    return { known: true, count: n };
  }

  // M3 wave 1 stubs (Task 0): the names every lane builds on, with the signatures of
  // `CaseService` (parameters left out until a lane reads them). Lane 1 replaces
  // `sessionCases`, `closeForRemoval` and `closeOrphans`; lane 2 the hold functions.

  function sessionCases(): SessionCases {
    return { counted: 0, stalled: false };
  }

  function closeForRemoval(): RemovalEffects {
    return { settle: () => undefined };
  }

  function closeOrphans(): void {
    // Stub: nothing to close yet.
  }

  function startHold(): { holdId: string } {
    throw new HttpError(404, NOT_BUILT);
  }

  function cancelHold(): void {
    throw new HttpError(404, NOT_BUILT);
  }

  function claimHold(): number {
    throw new HttpError(404, NOT_BUILT);
  }

  /** The full call while its input is in memory (spec 3.5); null once freed or never kept. */
  function callOf(caseId: string): CaseCall | null {
    const row = getCase(db, caseId);
    const input = memory.get(caseId)?.input;
    if (!row || row.toolName === null || input === undefined) return null;
    return { sessionId: row.sessionId, tool: row.toolName, input, cwd: row.cwd };
  }

  return {
    deps,
    store,
    db,
    releases,
    memory,
    listeners,
    answerWait,
    awaiting,
    notDelivered,
    append,
    sign,
    viewContext,
    orderContext,
    get,
    view,
    settle,
    publish,
    deliveryStateOf,
    askerWaits,
    deliversByPty,
    enqueueTurn,
    deliveredToAsker,
    park,
    close,
    classifyCall,
    ruleRefusal,
    scheduleBlast,
    count,
    sessionCases,
    closeForRemoval,
    closeOrphans,
    startHold,
    cancelHold,
    claimHold,
    callOf,
  };
}

export type CaseCore = ReturnType<typeof createCaseCore>;
