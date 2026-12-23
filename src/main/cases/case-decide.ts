// Decisions, Send again, PTY delivery confirmation and the asker's long poll (spec 1.5, 4.2).
import { WAIT_ENDED_TEXT, type AnswerPollResponse, type CaseView } from '../../shared/api-types';
import type { Decision, Verdict } from '../../shared/cases';
import { hasCommandText } from '../../shared/command-text';
import { HttpError } from '../api/router';
import { getCase, getSession, type CaseRow } from '../store/projections';
import { HOLD_MS, POLL_S } from '../timings';
import type { Asker, CaseMemory } from './case-memory';
import { decisionOfRow, denyEventId, spoolTextMatches, type OpenEffects } from './check-order';
import { answerOutput } from './hook-output';
import { isReleaseExpired } from './releases';
import { assertTransition } from './transitions';
import type { StoredFacts } from './types';
import {
  CHECK_FAILED_MESSAGE,
  HOLD_MESSAGE,
  NO_RULE_MESSAGE,
  deliveredForLatest,
  decisionPayload,
  hasNoVerdict,
  isTerminalOnly,
  isTextQuestion,
  OFFERED,
  newEffects,
} from './case-service-helpers';
import type { CaseCore } from './case-core';
import type { LifecycleQueries } from './case-lifecycle';

/** A1: an auto-block whose command was not kept cannot be allowed; its card offers Dismiss. */
export const A1_REFUSAL_TEXT =
  'The command of this block was not kept. Dismiss it, or run it again in the session.';

export function createCaseDecide(core: CaseCore, queries: LifecycleQueries) {
  const {
    deps,
    store,
    db,
    releases,
    memory,
    answerWait,
    awaiting,
    notDelivered,
    append,
    sign,
    get,
    view,
    settle,
    deliveryStateOf,
    askerWaits,
    enqueueTurn,
    deliveredToAsker,
    classifyCall,
    ruleRefusal,
  } = core;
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

  /** The project a case's rule is kept in (C10); a case without one cannot keep a rule. */
  function projectOf(row: CaseRow): string {
    const projectId = row.projectId ?? getSession(db, row.sessionId)?.projectId ?? null;
    if (projectId === null || projectId === '') {
      throw new HttpError(422, 'This case has no project to keep the rule in', 'decision');
    }
    return projectId;
  }

  /**
   * A7: true when nobody would pick a decision up. The wait of an open permission or question
   * is over once its last known deadline passed, or when no asker waits and none may rejoin
   * after a restart. A danger case goes on through the PTY; a final case has its own 409.
   */
  function hasWaitEnded(row: CaseRow): boolean {
    if (row.state !== 'open' || (row.kind !== 'permission' && row.kind !== 'question')) {
      return false;
    }
    const deadline = queries.deadlineOf(row);
    const passed = deadline !== null && deadline <= deps.clock().getTime();
    return passed || (!askerWaits(row.id) && !queries.rejoinOpen(row.id));
  }

  /** Refuses the decision and publishes that the case can only be answered in the terminal. */
  function refuseEndedWait(caseId: string): never {
    memory.of(caseId).waitEnded = true;
    settle({ ...newEffects(), touched: [caseId] });
    throw new HttpError(409, WAIT_ENDED_TEXT, undefined, { code: 'wait-ended' });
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
    // Without its text the turn could not name the command (A1), whatever the facts say. A
    // decided case keeps its earlier answer (the same allow is a no-op, another one is 409).
    if (
      before.kind === 'auto-block' &&
      decision.kind === 'allow' &&
      before.state !== 'decided' &&
      !hasCommandText(before.text)
    ) {
      throw new HttpError(422, A1_REFUSAL_TEXT, 'decision');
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
    // Before the rule checks, so a late Always allow gets this reason; `decideNow` asks again.
    if (hasWaitEnded(before)) refuseEndedWait(caseId);
    if (decision.kind === 'allow-always') {
      // The card offers Always allow only with a rule and without a refusal (S3, C11).
      if (facts.suggestedRule === null) {
        throw new HttpError(422, NO_RULE_MESSAGE, 'decision');
      }
      if (facts.alwaysAllowRefusal != null) {
        throw new HttpError(422, facts.alwaysAllowRefusal, 'decision');
      }
      const session = getSession(db, before.sessionId);
      const projectId = projectOf(before);
      const memText = memory.get(before.id)?.text;
      const reason = await ruleRefusal(decision.rule, {
        cwd: before.cwd,
        worktree: session?.worktreePath ?? before.cwd,
        projectId,
        ...(typeof memText === 'string' ? { fullCommand: memText } : {}),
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
    const outcome = store.transaction(() => decideNow(caseId, decision, holdMs, effects));
    if (outcome === 'wait-ended') refuseEndedWait(caseId);
    settle(effects);
    return view(caseId);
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
   * transaction; delivery is queued only after the commit (logged before delivered). Writes
   * nothing when the wait has ended (A7).
   */
  function decideNow(
    caseId: string,
    decision: Decision,
    holdMs: number | null,
    effects: OpenEffects,
  ): 'decided' | 'wait-ended' {
    const row = getCase(db, caseId);
    if (!row) throw new HttpError(404, 'Unknown case');
    const dangerAllow = row.kind === 'danger' && decision.kind === 'allow';
    if (row.state === 'decided') {
      // A new hold after an expired, unused release is `decided → decided` (ruling C4). A
      // release that was used ran its command already: the same allow is a no-op then.
      if (!newHoldOf(row, decision)) {
        if (isSameDecidedDecision(row, decision)) return 'decided';
        throw new HttpError(409, 'This case is already decided');
      }
    }
    assertTransition(row.state, 'decided', { kind: row.kind, origin: 'app' });
    // The wait may have ended while a rule was checked.
    if (hasWaitEnded(row)) return 'wait-ended';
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
      ruleId = deps.rules.add(projectOf(row), decision.rule, caseId).id;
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
    return 'decided';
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
      // An allow logged without its text (before A1) has no turn to type again.
      if (row.kind === 'auto-block' && decision?.kind === 'allow' && !hasCommandText(row.text)) {
        throw new HttpError(422, A1_REFUSAL_TEXT, 'decision');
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

  return { decide, sendAgain, confirmDelivery, poll };
}
