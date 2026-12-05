// The case service (spec section 1, 2.2): every thing that needs the user is one case. Cases are
// a projection of the event log; this service checks each change against the one transition
// table, logs it, then tells the asker. The full command text and tool input of a case live
// only in app memory (case-memory.ts, spec 3.5); events carry SHA-256 and redacted text.
//
// Task 5a builds open, join, the check order, releases, import of parked records, views and the
// minimum of decide and poll. Tasks 5b (decisions, close signals, restart rules, PTY delivery)
// and 5c (derived cases, rule store, inbox) complete the methods that throw "not implemented".
import { randomUUID } from 'node:crypto';
import type {
  AnswerPollResponse,
  CaseView,
  OpenCaseRequest,
  OpenCaseResponse,
} from '../../shared/api-types';
import { caseKeyString, type Decision, type Verdict } from '../../shared/cases';
import type {
  AuditEntry,
  CaseDecidedPayload,
  CaseFacts,
  CaseOpenedPayload,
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
  type CaseRow,
  type SessionRow,
} from '../store/projections';
import { HOLD_DEADLINE_S, HOLD_MS, HOOK_TIMEOUT_S, POLL_S } from '../timings';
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
import { createReleases, isReleaseExpired } from './releases';
import { assertTransition } from './transitions';
import type { AppendEvent, CaseService, CaseServiceDeps, SignAnswer } from './types';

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

/** The decision as the log keeps it: no free text, a deny note as its SHA-256 only. */
function decisionPayload(decision: Decision): CaseDecidedPayload['decision'] {
  switch (decision.kind) {
    case 'deny':
      return {
        kind: 'deny',
        stop: decision.stop,
        ...(decision.note === null ? {} : { noteSha256: sha256Hex(decision.note) }),
      };
    case 'allow-always':
      return { kind: 'allow-always' };
    case 'answer':
      return { kind: 'answer', answerCount: Object.keys(decision.answers).length };
    default:
      return { kind: decision.kind };
  }
}

/**
 * Case facts as this service stores them. `noVerdict` marks a case whose danger check failed
 * (at open, or in the parked record); an allow on it checks again first (Z4). The shared
 * `CaseFacts` has no such field, and the projections keep facts as JSON, so it lives here.
 */
type StoredFacts = CaseFacts & { noVerdict?: true };
const NO_VERDICT = { noVerdict: true } as const;

function hasNoVerdict(row: CaseRow): boolean {
  return (row.facts as StoredFacts).noVerdict === true;
}

function notImplemented(task: '5b' | '5c'): never {
  throw new Error(`not implemented: Task ${task}`);
}

function newEffects(): OpenEffects {
  return { touched: [], audits: [], after: [] };
}

export function createCaseService(deps: CaseServiceDeps): CaseService {
  const { store } = deps;
  const db = store.db;
  const releases = createReleases({ store, clock: deps.clock });
  const memory = createCaseMemories();
  const listeners = new Set<(c: CaseView) => void>();
  const answerWait = createAnswerWait();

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
        try {
          deps.publish({ v: 1, kind: 'case', case: v });
        } catch {
          // A failing stream must not turn a committed change into an error for the asker.
        }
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
  }

  function audit(caller: Caller, reason: string): AuditEntry {
    return { route: OPEN_ROUTE, presented: caller.capability, sessionId: caller.sessionId, reason };
  }

  function refuse(caller: Caller, reason: string, status = 422): never {
    deps.audit(audit(caller, reason));
    throw new HttpError(status, reason);
  }

  async function classifyCall(
    session: SessionRow,
    tool: string,
    input: unknown,
    cwd: string,
  ): Promise<Verdict> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('classify timed out'));
      }, CLASSIFY_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        deps.classify({
          tool,
          input,
          cwd,
          worktree: session.worktreePath,
          projectId: session.projectId,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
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

  function factsOf(
    req: OpenCaseRequest,
    session: SessionRow,
    text: string | null,
    ruleIds: string[],
    waitUntil: string | null,
  ): CaseFacts {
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
    const caseId = randomUUID();
    const ruleIds = verdict?.kind === 'hold' ? verdict.ruleIds : [];
    const facts = factsOf(req, session, text, ruleIds, asker.deadlineAt);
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
      const where = { sessionId: existing.sessionId, projectId: existing.projectId };
      append('case.joined', { caseId: existing.id, reason: 'asker', via: req.via }, where);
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
      return openOrJoin(req, session, verdict, effects);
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
    if (verdict.kind === 'hard-block') throw new HttpError(409, CHECK_FAILED_MESSAGE);
  }

  async function decide(
    caseId: string,
    input: { decision: Decision; holdMs: number | null },
  ): Promise<CaseView> {
    const { decision, holdMs } = input;
    if (decision.kind === 'allow-always') notImplemented('5c');
    if (decision.kind !== 'allow' && decision.kind !== 'deny') notImplemented('5b');
    const before = getCase(db, caseId);
    if (!before) throw new HttpError(404, 'Unknown case');
    const dangerAllow = before.kind === 'danger' && decision.kind === 'allow';
    if (dangerAllow && (holdMs === null || holdMs < HOLD_MS)) {
      throw new HttpError(422, 'Hold the button to allow a dangerous command', 'holdMs');
    }
    // Whatever the case went through since, an allow without a verdict checks again (Z4).
    if (dangerAllow && hasNoVerdict(before)) await recheck(before);
    const effects = newEffects();
    store.transaction((): void => {
      const row = getCase(db, caseId);
      if (!row) throw new HttpError(404, 'Unknown case');
      if (row.state === 'decided') {
        // A new hold after an expired release is `decided → decided` (ruling C4); otherwise the
        // same decision again is a no-op and another one is refused.
        const release = releases.latestOfCase(caseId);
        const newHold =
          dangerAllow &&
          row.decision?.kind === 'allow' &&
          release !== undefined &&
          isReleaseExpired(release, deps.clock());
        if (!newHold) {
          if (row.decision?.kind === decision.kind) return;
          throw new HttpError(409, 'This case is already decided');
        }
      }
      assertTransition(row.state, 'decided', { kind: row.kind, origin: 'app' });
      const where = { sessionId: row.sessionId, projectId: row.projectId };
      append(
        'case.decided',
        { caseId, decision: decisionPayload(decision), holdMs },
        where,
        decision.kind === 'deny' ? denyEventId(caseId) : undefined,
      );
      if (dangerAllow) {
        // While the asker waits the clock starts now; a parked case's clock starts at the
        // confirmed PTY delivery (spec 1.4, 1.5; Task 5b).
        const askerWaits = row.state === 'open';
        releases.create(
          {
            caseId,
            sessionId: row.sessionId,
            projectId: row.projectId,
            inputHash: row.inputHash,
            cwd: row.cwd,
          },
          askerWaits ? releases.expiryFrom(deps.clock()) : null,
        );
      }
      effects.after.push(() => {
        memory.of(caseId).decision = decision;
      });
      effects.touched.push(caseId);
    });
    settle(effects);
    const v = get(caseId);
    if (!v) throw new HttpError(404, 'Unknown case');
    return v;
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
    const decision = mem.decision ?? decisionOfRow(row);
    if (decision === null) return { status: 'closed' };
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
    return {
      status: 'answered',
      signed: sign(caseId, bound, answerOutput(row.kind, mem.input, decision)),
    };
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

  function expire(filter: { sessionId?: string }, reason: 'restart' | 'session-resume'): void {
    const effects = newEffects();
    effects.touched.push(...store.transaction(() => releases.expireAll(filter, reason)));
    settle(effects);
  }

  return {
    open,
    poll,
    decide,
    sendAgain: () => Promise.reject(new Error('not implemented: Task 5b')),
    signal: () => notImplemented('5b'),
    openDerived: () => Promise.reject(new Error('not implemented: Task 5c')),
    // Returns void, so a rejected promise would go unhandled; it throws until Task 5c.
    closeDerived: () => notImplemented('5c'),
    importParked,
    reopenAfterRestart: () => {
      // Task 5a part: every release of the last run expires with the app restart (spec 1.4,
      // 2.2). Task 5b adds the REJOIN_S timer for open danger cases and the dropped PTY
      // deliveries, and calls `memory.pruneAll` from `sweep`.
      expire({}, 'restart');
    },
    onSessionResumed: (sessionId) => {
      expire({ sessionId }, 'session-resume');
    },
    sweep: () => notImplemented('5b'),
    count: () => notImplemented('5c'),
    inbox: () => notImplemented('5c'),
    get,
    onChange: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
