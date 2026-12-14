// Close signals, the sweep, session resume and the restart rules (spec 1.1, 1.4, 1.5, 4.2).
import type { NoticeView } from '../../shared/api-types';
import { caseKeyString } from '../../shared/cases';
import {
  findCaseByKey,
  getCase,
  listCases,
  releaseUsedBy,
  type CaseRow,
} from '../store/projections';
import { REJOIN_S } from '../timings';
import { decisionOfRow, type OpenEffects } from './check-order';
import type { CaseSignal, StalledOpen } from './types';
import {
  RAN_WITHOUT_HOLD_TEXT,
  ASKER_GONE,
  deliveredForLatest,
  signalMatches,
  isTerminalOnly,
  isTextQuestion,
  newEffects,
} from './case-service-helpers';
import type { CaseCore } from './case-core';

/** What the lifecycle knows that a decision asks about (M3 wave 1, A7). */
export interface LifecycleQueries {
  /** When the last asker of a case stops waiting: the latest deadline it knows of. */
  deadlineOf(row: CaseRow): number | null;
  /** True while the restart rejoin window is open for this case. */
  rejoinOpen(caseId: string): boolean;
}

export function createCaseLifecycle(core: CaseCore) {
  const {
    deps,
    store,
    db,
    releases,
    memory,
    awaiting,
    notDelivered,
    append,
    settle,
    publish,
    askerWaits,
    deliversByPty,
    enqueueTurn,
    park,
    close,
  } = core;
  /** After a restart: open asker cases that must be re-sent before `until` (spec 1.1). */
  let rejoin: { until: number; caseIds: string[] } | null = null;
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

  /** True while the restart rejoin window is open and the case is one that may rejoin. */
  function rejoinOpen(caseId: string): boolean {
    return (
      rejoin !== null && deps.clock().getTime() < rejoin.until && rejoin.caseIds.includes(caseId)
    );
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
    // Freed text and askers change what the view shows (the command turns redacted): the
    // stream says so, or a client would keep the old view while a new snapshot shows the new.
    const freed = memory.pruneAll((caseId) => getCase(db, caseId)?.state, now);
    if (freed.length > 0) settle({ ...newEffects(), touched: freed });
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

  function reopenAfterRestart(): { stalledOpen: StalledOpen[] } {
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
    // M3 wave 1: the open stalled cases a later task hands back; none yet.
    return { stalledOpen: [] };
  }

  const queries: LifecycleQueries = { deadlineOf, rejoinOpen };
  return { signal, sweep, onSessionResumed, reopenAfterRestart, queries };
}
