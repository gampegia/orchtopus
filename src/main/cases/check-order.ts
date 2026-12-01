// The check order of `check`, `skill-check` and the guard (spec 2.2): (1) hard block, (2) a
// release for (session, tool input hash, cwd), (3) a retry of a parked or denied call. Step 4
// (open or join) is the case service's. Runs inside the open transaction.
import type { OpenCaseRequest, OpenCaseResponse } from '../../shared/api-types';
import { caseKeyString, type Decision, type Verdict } from '../../shared/cases';
import type { Db } from '../store/db';
import { lastPromptAt, listCases, type CaseRow } from '../store/projections';
import type { CaseMemories } from './case-memory';
import { isRecord } from './case-view';
import { answerOutput, parkOutput, preToolDeny } from './hook-output';
import type { Releases } from './releases';
import { assertTransition } from './transitions';
import type { AppendEvent, PtyDelivery, SignAnswer } from './types';

export interface CheckOrderContext {
  db: Db;
  releases: Releases;
  memory: CaseMemories;
  pty: PtyDelivery;
  append: AppendEvent;
  sign: SignAnswer;
}

/** The case key of an open request. */
export function caseKeyOf(req: OpenCaseRequest): string {
  return caseKeyString({
    sessionId: req.sessionId,
    kind: req.kind,
    toolUseId: req.toolUseId,
    inputHash: req.inputHash,
    cwd: req.cwd,
    askerNonce: req.askerNonce,
  });
}

/** The decision of a case whose memory a restart dropped; a deny note is lost. */
export function decisionOfRow(row: CaseRow): Decision | null {
  if (row.decision?.kind === 'allow') return { kind: 'allow' };
  if (row.decision?.kind === 'deny') {
    return { kind: 'deny', note: null, stop: row.decision.stop ?? false };
  }
  return null;
}

/**
 * True while a denied call is still denied at once: no `UserPromptSubmit` since the decision
 * whose prompt Orchtopus did not type itself (spec 2.2).
 */
export function denyWindowOpen(ctx: CheckOrderContext, row: CaseRow): boolean {
  const decidedAt = row.decidedAt;
  if (decidedAt === null) return false;
  const last = lastPromptAt(ctx.db, row.sessionId);
  if (last === null || last <= decidedAt) return true;
  const prompts = ctx.db
    .prepare<[string, string], { payload: string }>(
      `SELECT payload FROM events WHERE session_id = ? AND type = 'hook.received' AND at > ?
         ORDER BY seq`,
    )
    .all(row.sessionId, decidedAt);
  for (const { payload } of prompts) {
    const p = JSON.parse(payload) as { hookEventName?: unknown; data?: unknown };
    if (p.hookEventName !== 'UserPromptSubmit') continue;
    const fields = isRecord(p.data) ? p.data['fields'] : undefined;
    const sha = isRecord(fields) ? fields['prompt_sha256'] : undefined;
    if (typeof sha !== 'string' || !ctx.pty.isOwnPrompt(row.sessionId, sha)) return false;
  }
  return true;
}

/** Spec 2.2 steps 1 to 3 for a danger asker; null when the call goes on to step 4. */
export function checkOrder(
  ctx: CheckOrderContext,
  req: OpenCaseRequest,
  verdict: Verdict | null,
  touched: string[],
): OpenCaseResponse | null {
  const { releases, sign, append } = ctx;
  // Step 1: a hard block (the asker checks it locally first; this is the app's second line).
  if (verdict?.kind === 'hard-block') {
    return {
      status: 'answered',
      caseId: `hard-block:${verdict.ruleId}`,
      signed: sign(`hard-block:${verdict.ruleId}`, req, {
        outcome: 'deny',
        hookOutput: preToolDeny(verdict.reason),
      }),
    };
  }
  // Step 2: a release for (session, hash, cwd), unused or used by this tool_use_id. A call
  // without a tool_use_id cannot claim one, so it never passes on a release.
  if (req.toolUseId !== null) {
    const release = releases.find(req);
    if (release) {
      releases.claim(release, req.toolUseId, req.via);
      touched.push(release.caseId);
      return {
        status: 'answered',
        caseId: release.caseId,
        signed: sign(release.caseId, req, answerOutput('danger', req.input, { kind: 'allow' })),
      };
    }
  }
  // Step 3: a retry of a parked command or of a denied call (another key, same call).
  const key = caseKeyOf(req);
  const earlier = listCases(ctx.db, {
    sessionId: req.sessionId,
    kinds: ['danger'],
    states: ['parked', 'decided'],
  })
    .filter((c) => c.inputHash === req.inputHash && c.cwd === req.cwd && c.key !== key)
    .reverse();
  for (const c of earlier) {
    const where = { sessionId: c.sessionId, projectId: c.projectId };
    if (c.state === 'parked') {
      assertTransition('parked', 'parked', { kind: 'danger', origin: 'hook' });
      append('case.joined', { caseId: c.id, reason: 'retry-parked', via: req.via }, where);
      touched.push(c.id);
      return { status: 'answered', caseId: c.id, signed: sign(c.id, req, parkOutput()) };
    }
    if (c.decision?.kind === 'deny' && denyWindowOpen(ctx, c)) {
      assertTransition('decided', 'decided', { kind: 'danger', origin: 'hook' });
      append('case.joined', { caseId: c.id, reason: 'retry-denied', via: req.via }, where);
      touched.push(c.id);
      const decision = ctx.memory.get(c.id)?.decision ?? decisionOfRow(c);
      const answer = decision === null ? parkOutput() : answerOutput('danger', req.input, decision);
      return { status: 'answered', caseId: c.id, signed: sign(c.id, req, answer) };
    }
  }
  return null;
}
