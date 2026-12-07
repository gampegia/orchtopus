// The check order of `check`, `skill-check` and the guard (spec 2.2): (1) hard block, (2) a
// release for (session, tool input hash, cwd), (3) a retry of a parked or denied call. Step 1
// opens a case, so the case service runs it; this file runs steps 2 and 3. Step 4 (open or
// join) is the case service's. Runs inside the open transaction.
import type { OpenCaseRequest, OpenCaseResponse } from '../../shared/api-types';
import { caseKeyString, type Decision } from '../../shared/cases';
import type { AuditEntry } from '../../shared/events';
import { capParkCommand } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import type { Db } from '../store/db';
import { getCase, lastPromptAt, listCases, type CaseRow } from '../store/projections';
import type { CaseMemories } from './case-memory';
import { isRecord, shellCommand } from './case-view';
import { answerOutput, parkOutput } from './hook-output';
import type { Releases } from './releases';
import { assertTransition } from './transitions';
import type { AppendEvent, PtyDelivery, SignAnswer } from './types';

/** Case ids of parked records imported from the spool (`parked-<record id>`). */
export const SPOOL_CASE_PREFIX = 'parked-';

export interface CheckOrderContext {
  db: Db;
  releases: Releases;
  memory: CaseMemories;
  pty: PtyDelivery;
  append: AppendEvent;
  sign: SignAnswer;
}

/** What an open does besides its answer; the service acts on it after the commit. */
export interface OpenEffects {
  /** Cases that changed (published, listeners, polls woken). */
  touched: string[];
  /** Refusals to log as `audit.refused` after the commit. */
  audits: AuditEntry[];
  /** Memory changes, applied only once the events are committed. */
  after: (() => void)[];
  /** Cases whose release a call claimed in step 2: the decision reached the session. */
  claimed: string[];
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

/** The event id of a case's deny decision: a deny happens at most once per case. */
export function denyEventId(caseId: string): string {
  return `case.decided:${caseId}:deny`;
}

/**
 * The decision of a case whose memory a restart dropped; a deny note is lost. A removed rule
 * is not sent again: the asker gets a plain allow (S5).
 */
export function decisionOfRow(row: CaseRow, db?: Db): Decision | null {
  if (row.decision?.kind === 'allow') return { kind: 'allow' };
  if (row.decision?.kind === 'allow-always') {
    const ruleId = row.decision.ruleId;
    if (db !== undefined && ruleId !== undefined) {
      const found = db
        .prepare<[string], { rule_text: string }>(
          'SELECT rule_text FROM rules WHERE id = ? AND removed = 0',
        )
        .get(ruleId);
      if (found) return { kind: 'allow-always', rule: found.rule_text };
    }
    return { kind: 'allow' };
  }
  if (row.decision?.kind === 'deny') {
    return { kind: 'deny', note: null, stop: row.decision.stop ?? false };
  }
  return null;
}

/**
 * The redacted command a spool case shows matches this call (spec 3.5). A parked record carries
 * only redacted text next to the hash, so a planted record could show harmless text on a card
 * whose release matches a dangerous command. True for every other case.
 */
export function spoolTextMatches(row: CaseRow, command: string | null): boolean {
  if (!row.id.startsWith(SPOOL_CASE_PREFIX)) return true;
  return command !== null && capParkCommand(redact(command)) === row.text;
}

/**
 * True while a denied call is still denied at once: no `UserPromptSubmit` after the deny
 * decision whose prompt Orchtopus did not type itself (spec 2.2). A prompt without a hash is
 * not the user's. Bounded by the decision's event sequence, so it never scans the whole log.
 */
export function denyWindowOpen(ctx: CheckOrderContext, row: CaseRow): boolean {
  const decidedAt = row.decidedAt;
  if (decidedAt === null) return false;
  const last = lastPromptAt(ctx.db, row.sessionId);
  if (last === null || last < decidedAt) return true;
  const decided = ctx.db
    .prepare<[string], { seq: number }>('SELECT seq FROM events WHERE id = ?')
    .get(denyEventId(row.id));
  if (!decided) return false;
  const prompts = ctx.db
    .prepare<[number, string], { payload: string }>(
      `SELECT payload FROM events WHERE seq > ? AND session_id = ? AND type = 'hook.received'
         ORDER BY seq`,
    )
    .all(decided.seq, row.sessionId);
  for (const { payload } of prompts) {
    const p = JSON.parse(payload) as { hookEventName?: unknown; data?: unknown };
    if (p.hookEventName !== 'UserPromptSubmit') continue;
    const fields = isRecord(p.data) ? p.data['fields'] : undefined;
    const sha = isRecord(fields) ? fields['prompt_sha256'] : undefined;
    if (typeof sha !== 'string') continue;
    if (!ctx.pty.isOwnPrompt(row.sessionId, sha)) return false;
  }
  return true;
}

/**
 * Spec 2.2 steps 2 and 3 for a danger asker; null when the call goes on to step 4. Without a
 * verdict (`useReleases: false`, the danger check failed) step 2 is skipped: no release passes
 * a call the detector has not seen.
 */
export function checkOrder(
  ctx: CheckOrderContext,
  req: OpenCaseRequest,
  effects: OpenEffects,
  options: { useReleases: boolean },
): OpenCaseResponse | null {
  const { releases, sign, append } = ctx;
  // Step 2: a release for (session, hash, cwd), unused or used by this tool_use_id. A call
  // without a tool_use_id cannot claim one, so it never passes on a release.
  if (options.useReleases && req.toolUseId !== null) {
    const release = releases.find(req);
    const owner = release ? getCase(ctx.db, release.caseId) : undefined;
    if (release && owner) {
      if (spoolTextMatches(owner, shellCommand(req.tool, req.input))) {
        releases.claim(release, req.toolUseId, req.via);
        effects.touched.push(release.caseId);
        effects.claimed.push(release.caseId);
        return {
          status: 'answered',
          caseId: release.caseId,
          signed: sign(release.caseId, req, answerOutput('danger', req.input, { kind: 'allow' })),
        };
      }
      // The parked record's text does not match this call: never pass on its release.
      effects.audits.push({
        route: 'POST /v1/cases',
        presented: 'hook',
        sessionId: req.sessionId,
        reason: 'The parked record text does not match the call; its release is not used',
      });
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
      effects.touched.push(c.id);
      return { status: 'answered', caseId: c.id, signed: sign(c.id, req, parkOutput()) };
    }
    if (c.decision?.kind === 'deny' && denyWindowOpen(ctx, c)) {
      assertTransition('decided', 'decided', { kind: 'danger', origin: 'hook' });
      append('case.joined', { caseId: c.id, reason: 'retry-denied', via: req.via }, where);
      effects.touched.push(c.id);
      const decision: Decision = ctx.memory.get(c.id)?.decision ?? {
        kind: 'deny',
        note: null,
        stop: c.decision.stop ?? false,
      };
      return {
        status: 'answered',
        caseId: c.id,
        signed: sign(c.id, req, answerOutput('danger', req.input, decision)),
      };
    }
  }
  return null;
}
