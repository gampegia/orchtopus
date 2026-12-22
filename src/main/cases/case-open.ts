// Opening and joining cases: the hash check, the check order, the hard block and parked imports.
import { randomUUID } from 'node:crypto';
import type { OpenCaseRequest, OpenCaseResponse } from '../../shared/api-types';
import { caseKeyString, type Decision, type Verdict } from '../../shared/cases';
import type { AuditEntry, CaseFacts, CaseOpenedPayload } from '../../shared/events';
import { hashToolInput } from '../../shared/hash';
import { showHidden } from '../../shared/hidden-chars';
import { capParkCommand, type ParkRecord } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import { shellFlags } from '../../shared/tool-input';
import { capText, isIsoTime } from '../../shared/wire-values';
import { HttpError, type Caller } from '../api/router';
import {
  findCaseByKey,
  getCase,
  getSession,
  listCases,
  type SessionRow,
} from '../store/projections';
import { HOLD_DEADLINE_S, HOOK_TIMEOUT_S } from '../timings';
import type { Asker } from './case-memory';
import {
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
  type OpenEffects,
} from './check-order';
import { answerOutput, parkOutput } from './hook-output';
import { assertTransition } from './transitions';
import type { StoredFacts } from './types';
import {
  OPEN_ROUTE,
  DESCRIPTION_MAX,
  CHECK_FAILED_AUDIT,
  CHECK_FAILED_JOINED_AUDIT,
  CHECK_FAILED_RETRY_AUDIT,
  CHECK_FAILED_NO_CASE_AUDIT,
  decisionPayload,
  NO_VERDICT,
  hasNoVerdict,
  isTerminalOnly,
  newEffects,
} from './case-service-helpers';
import type { CaseCore } from './case-core';

export function createCaseOpen(core: CaseCore) {
  const {
    deps,
    store,
    db,
    memory,
    notDelivered,
    append,
    sign,
    orderContext,
    settle,
    deliveredToAsker,
    close,
    classifyCall,
    ruleRefusal,
    scheduleBlast,
  } = core;
  function audit(caller: Caller, reason: string): AuditEntry {
    return { route: OPEN_ROUTE, presented: caller.capability, sessionId: caller.sessionId, reason };
  }

  function refuse(caller: Caller, reason: string, status = 422): never {
    deps.audit(audit(caller, reason));
    throw new HttpError(status, reason);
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
      // Redact the uncut text, then cut: a token across the display cut is never half-kept (S1).
      redactedText:
        text === null
          ? null
          : capParkCommand(redact(displayText(req.tool, req.input, Infinity) ?? text)),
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
        const fullCmd = req.commandFull ?? shellCommand(req.tool, req.input);
        alwaysAllowRefusal = await ruleRefusal(rule, {
          cwd: req.cwd,
          worktree: session.worktreePath,
          projectId: session.projectId,
          ...(fullCmd !== null ? { fullCommand: fullCmd } : {}),
        });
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
    if (req.kind === 'danger' && outcome.status === 'open') {
      scheduleBlast(outcome.caseId, {
        tool: req.tool,
        input: req.input,
        cwd: req.cwd,
        worktree: session.worktreePath,
        projectId: session.projectId,
        sessionId: session.id,
      });
    }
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

  return { open, importParked };
}
