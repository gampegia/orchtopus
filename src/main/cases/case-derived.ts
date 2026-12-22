// Derived cases (auto-block, text question, terminal-only, stalled, auto-paused) and the inbox.
import { randomUUID } from 'node:crypto';
import type { CaseView, InboxView } from '../../shared/api-types';
import { caseKeyString, type CaseKind, type Verdict } from '../../shared/cases';
import { FINAL_CASES_KEPT } from '../../shared/client-state';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { showHidden } from '../../shared/hidden-chars';
import { capParkCommand } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import { shellFlags } from '../../shared/tool-input';
import { capText } from '../../shared/wire-values';
import { findCaseByKey, getSession, listCases, type CaseRow } from '../store/projections';
import { caseView, displayText, titleOf } from './case-view';
import type { DerivedCaseRequest, StoredFacts } from './types';
import {
  DESCRIPTION_MAX,
  CASE_RANK,
  asCloseSignal,
  isDerivedRow,
  cmpText,
  noticeFromEvent,
  NO_VERDICT,
  newEffects,
} from './case-service-helpers';
import type { CaseCore } from './case-core';

export function createCaseDerived(core: CaseCore) {
  const { deps, store, db, memory, append, viewContext, get, settle, close, classifyCall, count } =
    core;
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
      // Redact the uncut text, then cut: a token across the display cut is never half-kept (S1).
      const full =
        text === null || r.toolName === null ? null : displayText(r.toolName, r.input, Infinity);
      const redactedText = full === null ? null : capParkCommand(redact(full));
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
        if (isDerivedRow(row)) close(row, signal, 'app', effects);
      }
    });
    settle(effects);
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

  return { openDerived, closeDerived, inbox };
}
