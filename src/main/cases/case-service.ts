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
import type { CaseDecidedPayload, CaseFacts, CaseOpenedPayload } from '../../shared/events';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { showHidden } from '../../shared/hidden-chars';
import { capParkCommand, type ParkRecord } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import { SIGNATURE_TTL_S } from '../../shared/signed-types';
import { shellFlags } from '../../shared/tool-input';
import { capText, isIsoTime } from '../../shared/wire-values';
import { HttpError, type Caller } from '../api/router';
import { findCaseByKey, getCase, getSession, type SessionRow } from '../store/projections';
import { HOLD_DEADLINE_S, HOLD_MS, HOOK_TIMEOUT_S, POLL_S } from '../timings';
import { createAnswerWait } from './answer-wait';
import { createCaseMemories, type Asker } from './case-memory';
import {
  caseView,
  displayText,
  questionsOf,
  shellCommand,
  stringField,
  suggestedRuleOf,
  titleOf,
} from './case-view';
import { caseKeyOf, checkOrder, decisionOfRow, type CheckOrderContext } from './check-order';
import { answerOutput } from './hook-output';
import { createReleases } from './releases';
import { assertTransition } from './transitions';
import type { AppendEvent, CaseService, CaseServiceDeps, SignAnswer } from './types';

const OPEN_ROUTE = 'POST /v1/cases';
const DESCRIPTION_MAX = 1000;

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

function notImplemented(task: '5b' | '5c'): never {
  throw new Error(`not implemented: Task ${task}`);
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

  /** After a commit: publish the view, tell listeners and wake the polls of this case. */
  function changed(caseIds: readonly string[]): void {
    for (const caseId of new Set(caseIds)) {
      const v = get(caseId);
      if (v) {
        deps.publish({ v: 1, kind: 'case', case: v });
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

  function refuse(caller: Caller, reason: string, status = 422): never {
    deps.audit({
      route: OPEN_ROUTE,
      presented: caller.capability,
      sessionId: caller.sessionId,
      reason,
    });
    throw new HttpError(status, reason);
  }

  function waitUntilOf(deadlineAt: string): string {
    const now = deps.clock().getTime();
    const deadline = isIsoTime(deadlineAt) ? Date.parse(deadlineAt) : Number.NaN;
    if (Number.isNaN(deadline) || deadline <= now || deadline > now + HOOK_TIMEOUT_S * 1000) {
      return new Date(now + HOLD_DEADLINE_S * 1000).toISOString();
    }
    return deadlineAt;
  }

  /** Step 4: open the case or join the one with this key. Runs inside a transaction. */
  function openOrJoin(
    req: OpenCaseRequest,
    session: SessionRow,
    verdict: Verdict | null,
    touched: string[],
  ): OpenCaseResponse {
    const key = caseKeyOf(req);
    const text = displayText(req.tool, req.input);
    const asker: Asker = {
      via: req.via,
      toolUseId: req.toolUseId,
      deadlineAt: waitUntilOf(req.deadlineAt),
    };
    const existing = findCaseByKey(db, key);
    if (existing) {
      const mem = memory.of(existing.id);
      // The hash was checked against the stored one, so the full text may come back (spec 2.2).
      if (mem.text === null) mem.text = text;
      if (mem.input === undefined) mem.input = req.input;
      const isNew = !mem.askers.has(req.askerNonce);
      mem.askers.set(req.askerNonce, asker);
      const where = { sessionId: existing.sessionId, projectId: existing.projectId };
      const inDeadline = Date.parse(asker.deadlineAt) > deps.clock().getTime();
      if (existing.state === 'parked' && existing.kind === 'danger' && inDeadline) {
        assertTransition('parked', 'open', { kind: 'danger', origin: 'hook' });
        append('case.reopened', { caseId: existing.id, via: req.via }, where);
      } else if (isNew) {
        append('case.joined', { caseId: existing.id, reason: 'asker', via: req.via }, where);
      }
      touched.push(existing.id);
      const state = getCase(db, existing.id)?.state ?? existing.state;
      return { status: 'open', caseId: existing.id, state, joined: true };
    }
    const caseId = randomUUID();
    const questions = req.kind === 'question' ? questionsOf(req.input) : null;
    const description = stringField(req.input, 'description') ?? req.description;
    const facts: CaseFacts = {
      title: titleOf(req.kind, req.tool, questions),
      description: description === null ? null : capText(redact(description), DESCRIPTION_MAX),
      ruleIds: verdict?.kind === 'hold' ? verdict.ruleIds : [],
      category: null,
      outsideWorktree: false,
      hiddenCharCount: text === null ? 0 : showHidden(text).count,
      questions,
      suggestedRule: ((rule) => (rule === null ? null : redact(rule)))(
        suggestedRuleOf(req, session),
      ),
      shellFlags: shellFlags(req.tool, req.input),
      waitUntil: asker.deadlineAt,
    };
    const payload: CaseOpenedPayload = {
      caseId,
      sessionId: req.sessionId,
      projectId: session.projectId,
      kind: req.kind,
      key,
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
    append('case.opened', payload, { sessionId: req.sessionId, projectId: session.projectId });
    memory.set(caseId, {
      text,
      input: req.input,
      decision: null,
      askers: new Map([[req.askerNonce, asker]]),
    });
    touched.push(caseId);
    return { status: 'open', caseId, state: 'open', joined: false };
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
    const known = findCaseByKey(db, caseKeyOf(req));
    if (known && (known.inputHash !== inputHash || known.cwd !== req.cwd)) {
      refuse(caller, 'The request does not match the stored tool input hash');
    }
    let verdict: Verdict | null = null;
    if (!req.lookupOnly) {
      try {
        verdict = await deps.classify({
          tool: req.tool,
          input: req.input,
          cwd: req.cwd,
          worktree: session.worktreePath,
          projectId: session.projectId,
        });
      } catch {
        // No verdict: a danger call still gets its card; nothing is allowed without the user.
        verdict = null;
      }
    }
    const touched: string[] = [];
    const response = store.transaction((): OpenCaseResponse => {
      if (req.kind === 'danger') {
        const early = checkOrder(orderContext, req, verdict, touched);
        if (early) return early;
      }
      if (req.lookupOnly) return { status: 'none' };
      return openOrJoin(req, session, verdict, touched);
    });
    changed(touched);
    return response;
  }

  function importParked(records: readonly ParkRecord[]): void {
    const touched: string[] = [];
    store.transaction(() => {
      for (const r of records) {
        const session = getSession(db, r.sessionId);
        // A record of a removed session has no card to go on.
        if (!session) continue;
        const caseId = `parked-${r.id}`;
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
        touched.push(caseId);
      }
    });
    changed(touched);
  }

  async function decide(
    caseId: string,
    input: { decision: Decision; holdMs: number | null },
  ): Promise<CaseView> {
    const { decision, holdMs } = input;
    if (decision.kind === 'allow-always') notImplemented('5c');
    if (decision.kind !== 'allow' && decision.kind !== 'deny') notImplemented('5b');
    const changedNow = store.transaction((): boolean => {
      const row = getCase(db, caseId);
      if (!row) throw new HttpError(404, 'Unknown case');
      const dangerAllow = row.kind === 'danger' && decision.kind === 'allow';
      if (dangerAllow && (holdMs === null || holdMs < HOLD_MS)) {
        throw new HttpError(422, 'Hold the button to allow a dangerous command', 'holdMs');
      }
      if (row.state === 'decided') {
        // A new hold after an expired release is `decided → decided` (ruling C4); otherwise the
        // same decision again is a no-op and another one is refused.
        const release = releases.latestOfCase(caseId);
        const newHold =
          dangerAllow && row.decision?.kind === 'allow' && release?.state === 'expired';
        if (!newHold) {
          if (row.decision?.kind === decision.kind) return false;
          throw new HttpError(409, 'This case is already decided');
        }
      }
      assertTransition(row.state, 'decided', { kind: row.kind, origin: 'app' });
      const where = { sessionId: row.sessionId, projectId: row.projectId };
      append('case.decided', { caseId, decision: decisionPayload(decision), holdMs }, where);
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
      memory.of(caseId).decision = decision;
      return true;
    });
    if (changedNow) changed([caseId]);
    const v = get(caseId);
    if (!v) throw new HttpError(404, 'Unknown case');
    return Promise.resolve(v);
  }

  /** The poll answer now; claims the release of a danger allow for the asker's call. */
  function answerNow(
    caseId: string,
    q: { sessionId: string; nonce: string },
    touched: string[],
  ): AnswerPollResponse | 'unknown' {
    const row = getCase(db, caseId);
    if (!row || row.sessionId !== q.sessionId) return 'unknown';
    const asker = memory.get(caseId)?.askers.get(q.nonce);
    if (!asker) return 'unknown';
    if (row.state === 'open') return { status: 'pending' };
    if (row.state !== 'decided') return { status: 'closed' };
    const decision = memory.get(caseId)?.decision ?? decisionOfRow(row);
    if (decision === null) return { status: 'closed' };
    if (row.kind === 'danger' && decision.kind === 'allow') {
      // Only a release passes a held call: bound to this call's tool_use_id (spec 1.4).
      if (asker.toolUseId === null) return { status: 'closed' };
      const release = releases.find({ ...row, toolUseId: asker.toolUseId });
      if (!release || release.caseId !== caseId) return { status: 'closed' };
      releases.claim(release, asker.toolUseId, asker.via);
      touched.push(caseId);
    }
    const bound = {
      askerNonce: q.nonce,
      sessionId: row.sessionId,
      inputHash: row.inputHash,
      cwd: row.cwd,
    };
    const input = memory.get(caseId)?.input;
    return {
      status: 'answered',
      signed: sign(caseId, bound, answerOutput(row.kind, input, decision)),
    };
  }

  async function poll(
    caseId: string,
    q: { sessionId: string; nonce: string; waitSeconds: number },
    abort: AbortSignal,
  ): Promise<AnswerPollResponse | 'unknown'> {
    const waitMs = Math.min(Math.max(q.waitSeconds, 0), POLL_S) * 1000;
    const until = Date.now() + waitMs;
    for (;;) {
      const touched: string[] = [];
      const answer = store.transaction(() => answerNow(caseId, q, touched));
      changed(touched);
      if (answer === 'unknown' || answer.status !== 'pending') return answer;
      const left = until - Date.now();
      if (left <= 0 || abort.aborted) return answer;
      await answerWait.wait(caseId, left, abort);
    }
  }

  return {
    open,
    poll,
    decide,
    sendAgain: () => notImplemented('5b'),
    signal: () => notImplemented('5b'),
    openDerived: () => notImplemented('5c'),
    closeDerived: () => notImplemented('5c'),
    importParked,
    reopenAfterRestart: () => {
      // Task 5a part: every unused release expires with the app restart (spec 1.4, 2.2). Task 5b
      // adds the REJOIN_S timer for open danger cases and the dropped PTY deliveries.
      changed(store.transaction(() => releases.expireAll({}, 'restart')));
    },
    onSessionResumed: (sessionId) => {
      changed(store.transaction(() => releases.expireAll({ sessionId }, 'session-resume')));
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
