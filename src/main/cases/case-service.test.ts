import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { caseKeyString, type Verdict } from '../../shared/cases';
import { FINAL_CASES_KEPT } from '../../shared/client-state';
import type { CaseOpenedPayload } from '../../shared/events';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { PARK_COMMAND_MAX, PARK_REASON, type ParkRecord } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import { TRUNCATED_MARKER } from '../../shared/wire-values';
import { HttpError } from '../api/router';
import { hookCaller, UI_CALLER } from '../api/testing';
import { getCase } from '../store/projections';
import { HOLD_DEADLINE_S, HOLD_MS, REJOIN_S } from '../timings';
import {
  CHECK_FAILED_AUDIT,
  CHECK_FAILED_MESSAGE,
  CLASSIFY_TIMEOUT_MS,
  RAN_WITHOUT_HOLD_TEXT,
  RULE_UNVERIFIED,
} from './case-service';
import { permissionAllow, permissionDeny, preToolDeny } from './hook-output';
import { ptyMessage } from './pty-message';
import { createRuleStore } from './rules';
import {
  makeCaseHarness,
  nonce,
  OTHER_SESSION,
  OTHER_WORKTREE,
  SESSION,
  WORKTREE,
  type CaseHarness,
} from './testing';

let h: CaseHarness;

beforeEach(() => {
  h = makeCaseHarness();
});

afterEach(() => {
  vi.useRealTimers();
  h.close();
});

const caller = hookCaller(SESSION);
const HOLD: Verdict = { kind: 'hold', ruleIds: ['force-push'] };

/** Replaces the harness, for tests that need their own deps. */
function harness(over: Parameters<typeof makeCaseHarness>[0]): void {
  h.close();
  h = makeCaseHarness(over);
}

async function refusal(run: () => Promise<unknown>): Promise<HttpError | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return error instanceof HttpError ? error : null;
  }
}

function parkRecord(over: Partial<ParkRecord> = {}): ParkRecord {
  return {
    v: 1,
    id: `park-${nonce()}`,
    at: h.now().toISOString(),
    sessionId: SESSION,
    cwd: WORKTREE,
    tool: 'Bash',
    toolUseId: `toolu_${nonce()}`,
    inputHash: hashToolInput('Bash', { command: 'git push --force origin main' }),
    commandRedacted: 'git push --force origin main',
    ruleIds: ['force-push'],
    source: 'helper',
    reason: 'deadline',
    ...over,
  };
}

async function openCase(req = h.danger()): Promise<string> {
  const opened = await h.service.open(req, hookCaller(req.sessionId));
  if (opened.status !== 'open') throw new Error(`not open: ${opened.status}`);
  return opened.caseId;
}

const pollOf = (caseId: string, askerNonce: string, waitSeconds = 0, abort?: AbortSignal) =>
  h.service.poll(
    caseId,
    { sessionId: SESSION, nonce: askerNonce, waitSeconds },
    abort ?? new AbortController().signal,
  );

/**
 * A non-shell call whose card text (its canonical JSON) holds an `npm_` token that straddles the
 * 4,096 display cut: the cut keeps 4,084 code units plus the marker, so the token's first 20
 * characters sit right before it (M3 wave 1, security review S1).
 */
function tokenAtCut(): { input: { data: string }; token: string } {
  const token = `npm_${randomUUID().replaceAll('-', '').slice(0, 18)}${'Q7'.repeat(9)}`;
  // `{"data":"` is 9 code units; the token starts at 4,064 after a space (redact needs \b).
  const data = `${'a'.repeat(4064 - 9 - 1)} ${token} tail`;
  return { input: { data }, token };
}

describe('open', () => {
  it('a non-shell input is redacted before the display cut: a token at the cut never reaches case.opened (S1)', async () => {
    const { input, token } = tokenAtCut();
    expect(token).toMatch(/^npm_[A-Za-z0-9]{36}$/);
    const req = h.permission({ tool: 'mcp__acme__upload', input });
    const opened = await h.service.open(req, caller);
    expect(opened.status).toBe('open');
    const payload = h.events('case.opened')[0]?.payload as CaseOpenedPayload | undefined;
    expect(payload?.redactedText).toContain('[redacted]');
    expect(JSON.stringify(h.events())).not.toContain(token.slice(0, 20));
  });

  it('opens one case per key and a second asker joins it', async () => {
    const guard = h.danger({ via: 'guard' });
    const check = { ...guard, via: 'helper' as const, askerNonce: nonce() };
    const first = await h.service.open(guard, caller);
    expect(first).toMatchObject({ status: 'open', state: 'open', joined: false });
    const second = await h.service.open(check, caller);
    expect(second).toMatchObject({ status: 'open', state: 'open', joined: true });
    if (first.status !== 'open' || second.status !== 'open') throw new Error('not open');
    expect(second.caseId).toBe(first.caseId);
    expect(h.events('case.opened')).toHaveLength(1);
    expect(h.events('case.joined').map((e) => e.payload)).toEqual([
      { caseId: first.caseId, reason: 'asker', via: 'helper' },
    ]);
    const opened = h.events('case.opened')[0]?.payload as CaseOpenedPayload;
    expect(opened).toMatchObject({ origin: 'guard', state: 'open', toolUseId: guard.toolUseId });
    expect(opened.facts.ruleIds).toEqual(['force-push']);
  });

  it('no tool_use_id: the key uses askerNonce', async () => {
    const a = h.permission();
    const b = { ...a, askerNonce: nonce() };
    const first = await h.service.open(a, caller);
    const second = await h.service.open(b, caller);
    if (first.status !== 'open' || second.status !== 'open') throw new Error('not open');
    expect(second.caseId).not.toBe(first.caseId);
    const opened = h.events('case.opened').map((e) => e.payload as CaseOpenedPayload);
    expect(opened.map((p) => p.toolUseId)).toEqual([null, null]);
    expect(opened[0]?.key).toBe(
      caseKeyString({
        sessionId: SESSION,
        kind: 'permission',
        toolUseId: null,
        inputHash: a.inputHash,
        cwd: WORKTREE,
        askerNonce: a.askerNonce,
      }),
    );
    // The same asker again joins its own case.
    const again = await h.service.open(a, caller);
    expect(again).toMatchObject({ status: 'open', caseId: first.caseId, joined: true });
  });

  it('classifies only danger opens (C7)', async () => {
    const classify = vi.fn(() => Promise.resolve(HOLD));
    harness({ classify });
    await h.service.open(h.permission(), caller);
    await h.service.open(h.permission({ kind: 'question' }), caller);
    expect(classify).not.toHaveBeenCalled();
    await h.service.open(h.danger(), caller);
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it('importParked opens parked cases in one transaction; a second import adds nothing', () => {
    const records = [
      parkRecord(),
      parkRecord({ commandRedacted: 'rm -rf build', inputHash: sha256Hex('x') }),
    ];
    const transaction = vi.spyOn(h.store, 'transaction');
    h.service.importParked(records);
    expect(transaction).toHaveBeenCalledTimes(1);
    const opened = h.events('case.opened').map((e) => e.payload as CaseOpenedPayload);
    expect(opened).toHaveLength(2);
    expect(opened.every((p) => p.state === 'parked' && p.origin === 'spool')).toBe(true);
    const view = h.service.get(opened[0]?.caseId ?? '');
    expect(view).toMatchObject({
      kind: 'danger',
      state: 'parked',
      command: 'git push --force origin main',
      commandIsRedacted: true,
      ruleIds: ['force-push'],
      projectName: 'acme-app',
      sessionTask: SESSION,
      blastRadius: {
        status: 'unavailable',
        reason: 'The full command is kept only in memory, so details are hidden after a restart.',
      },
    });
    const count = h.events().length;
    h.service.importParked(records);
    expect(h.events()).toHaveLength(count);
  });

  it('importParked skips a record of a session the app does not know', () => {
    h.service.importParked([parkRecord({ sessionId: 'image-resize' })]);
    expect(h.events('case.opened')).toHaveLength(0);
  });

  it('keeps the full command in memory and only redacted text in the log', async () => {
    const secret = ['ghp', '_', 'a'.repeat(36)].join('');
    const req = h.danger({ command: `curl -H "Authorization: Bearer ${secret}" https://x.test` });
    const caseId = await openCase(req);
    expect(JSON.stringify(h.events())).not.toContain(secret);
    expect(h.service.get(caseId)).toMatchObject({
      command: req.commandFull,
      commandIsRedacted: false,
    });
  });

  it('publishes the case view and tells onChange listeners', async () => {
    const seen: string[] = [];
    const off = h.service.onChange((c) => seen.push(c.state));
    await h.service.open(h.danger(), caller);
    off();
    await h.service.open(h.danger({ command: 'git reset --hard' }), caller);
    expect(seen).toEqual(['open']);
    expect(h.published.filter((m) => m.kind === 'case')).toHaveLength(2);
  });

  it('a failing publish does not fail the committed open (C10)', async () => {
    harness({
      publish: () => {
        throw new Error('stream gone');
      },
    });
    const answer = await h.service.open(h.danger(), caller);
    expect(answer.status).toBe('open');
    expect(h.events('case.opened')).toHaveLength(1);
  });

  it('a danger card shows no description: Claude writes it outside the hash (X7)', async () => {
    const danger = await openCase(h.danger());
    expect(h.service.get(danger)?.description).toBeNull();
    const permission = await openCase(h.permission());
    expect(h.service.get(permission)?.description).toBe('Push the branch');
  });

  it('caps the suggested rule like the command text (S2)', async () => {
    const command = `echo ${'x'.repeat(PARK_COMMAND_MAX + 100)}`;
    const caseId = await openCase(h.permission({ command }));
    const rule = h.service.get(caseId)?.suggestedRule ?? '';
    expect(rule.length).toBeLessThanOrEqual(PARK_COMMAND_MAX + TRUNCATED_MARKER.length);
    expect(rule.endsWith(TRUNCATED_MARKER)).toBe(true);
  });

  it('suggests no rule in auto mode', async () => {
    h.addSession('i18n-de', WORKTREE, 'auto');
    const req = h.permission({ sessionId: 'i18n-de' });
    const opened = await h.service.open(req, hookCaller('i18n-de'));
    if (opened.status !== 'open') throw new Error('not open');
    expect(h.service.get(opened.caseId)?.suggestedRule).toBeNull();
  });

  it('shows the blast summary while the full text is in memory (S2)', async () => {
    harness({ blastSummary: () => 'at least 3 files outside the worktree' });
    const caseId = await openCase();
    expect(h.service.get(caseId)?.blastRadius).toEqual({
      status: 'ready',
      summary: 'at least 3 files outside the worktree',
      atLeast: false,
      reason: null,
    });
    harness({});
    const pending = await openCase();
    expect(h.service.get(pending)?.blastRadius).toMatchObject({ status: 'pending' });
    expect(h.service.get(await openCase(h.permission()))?.blastRadius).toBeNull();
  });
});

describe('hash check (spec 1.2)', () => {
  it('a first open whose inputHash differs from hashToolInput(tool, input) is refused with 422 and audit.refused and opens no case', async () => {
    const req = h.danger({
      command: 'npm test',
      inputHash: hashToolInput('Bash', { command: 'git push --force' }),
    });
    const error = await refusal(() => h.service.open(req, caller));
    expect(error?.status).toBe(422);
    expect(h.events('audit.refused').map((e) => e.payload)).toEqual([
      {
        route: 'POST /v1/cases',
        presented: 'hook',
        sessionId: SESSION,
        reason: 'The input hash does not match the tool input',
      },
    ]);
    expect(h.events('case.opened')).toHaveLength(0);
  });

  it('a commandFull that does not match input is refused the same way', async () => {
    const req = { ...h.danger({ command: 'git push --force' }), commandFull: 'npm test' };
    const error = await refusal(() => h.service.open(req, caller));
    expect(error?.status).toBe(422);
    expect(h.audits.map((a) => a.reason)).toEqual([
      'The command text does not match the tool input',
    ]);
    expect(h.events('case.opened')).toHaveLength(0);
  });

  it('a shell call without a command is refused with 422 and audit.refused', async () => {
    const req = h.danger({ input: { description: 'no command' } });
    const error = await refusal(() => h.service.open(req, caller));
    expect(error?.status).toBe(422);
    expect(h.audits.map((a) => a.reason)).toEqual(['The tool input has no command text to bind']);
    expect(h.events('case.opened')).toHaveLength(0);
  });

  it('an Edit-tool open is re-hashed from input and the card shows the edit target', async () => {
    const fixture = JSON.parse(
      readFileSync(
        join(
          process.cwd(),
          'tooling',
          'fake-claude',
          'fixtures',
          '2.1.332',
          'PermissionRequest.edit.json',
        ),
        'utf8',
      ),
    ) as { tool_input: Record<string, unknown> };
    const req = h.permission({ tool: 'Edit', input: fixture.tool_input });
    expect(req.inputHash).toBe(hashToolInput('Edit', fixture.tool_input));
    const caseId = await openCase(req);
    expect(h.service.get(caseId)?.command).toBe('C:\\work\\acme-app\\report-export.js');
    // The same hash with another input is refused.
    const other = { ...req, input: { ...fixture.tool_input, new_string: "'xml'" } };
    expect((await refusal(() => h.service.open(other, caller)))?.status).toBe(422);
  });

  it('a hook token of another session is 403 with audit.refused and opens nothing', async () => {
    const error = await refusal(() => h.service.open(h.danger(), hookCaller(OTHER_SESSION)));
    expect(error?.status).toBe(403);
    expect(h.audits.map((a) => a.reason)).toEqual([
      'A hook token can open cases of its own session only',
    ]);
    expect(h.events('case.opened')).toHaveLength(0);
    expect((await refusal(() => h.service.open(h.danger(), UI_CALLER)))?.status).toBe(403);
  });

  function changedInput(req: ReturnType<CaseHarness['danger']>) {
    const command = 'git push --force origin release';
    return {
      ...req,
      input: { command, description: 'Push the branch' },
      inputHash: hashToolInput('Bash', { command, description: 'Push the branch' }),
      commandFull: command,
      askerNonce: nonce(),
    };
  }

  it('a rejoin whose input differs from the stored hash is refused', async () => {
    const req = h.danger();
    await h.service.open(req, caller);
    expect((await refusal(() => h.service.open(changedInput(req), caller)))?.status).toBe(422);
    expect(h.audits.map((a) => a.reason)).toEqual([
      'The request does not match the stored tool input hash',
    ]);
  });

  it('two concurrent opens of one key with different input: the second is refused (C1)', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness({ classify: () => gate.then(() => HOLD) });
    const first = h.danger();
    const pending = [
      h.service.open(first, caller),
      refusal(() => h.service.open(changedInput(first), caller)),
    ] as const;
    release();
    const [opened, refused] = await Promise.all(pending);
    expect(opened.status).toBe('open');
    expect(refused?.status).toBe(422);
    expect(h.events('case.opened')).toHaveLength(1);
    expect(h.events('case.joined')).toHaveLength(0);
    expect(h.events('audit.refused')).toHaveLength(1);
  });
});

describe('check order (spec 2.2)', () => {
  it('a release for (session, hash, cwd) answers allow before the parked-retry check', async () => {
    const first = parkRecord();
    const second = parkRecord();
    h.service.importParked([first, second]);
    await h.service.decide(`parked-${first.id}`, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    expect(getCase(h.store.db, `parked-${second.id}`)?.state).toBe('parked');
    const retry = h.danger();
    const answer = await h.service.open(retry, caller);
    if (answer.status !== 'answered') throw new Error(`not answered: ${answer.status}`);
    expect(answer.caseId).toBe(`parked-${first.id}`);
    expect(answer.signed.body.outcome).toBe('allow');
    expect(h.verify(answer.signed, retry).ok).toBe(true);
    expect(h.events('release.used').map((e) => e.payload)).toEqual([
      expect.objectContaining({ usedBy: retry.toolUseId, via: 'helper' }),
    ]);
    expect(getCase(h.store.db, `parked-${second.id}`)?.retryCount).toBe(0);
  });

  it('lookupOnly answers none and opens no case when nothing matches', async () => {
    const answer = await h.service.open(h.danger({ lookupOnly: true }), caller);
    expect(answer).toEqual({ status: 'none' });
    expect(h.events('case.opened')).toHaveLength(0);
  });

  it('lookupOnly still answers a parked retry', async () => {
    h.service.importParked([parkRecord()]);
    const answer = await h.service.open(h.danger({ lookupOnly: true }), caller);
    expect(answer.status).toBe('answered');
  });

  it('a parked command retried gets a signed park answer and retry_count 1, no new card', async () => {
    const record = parkRecord();
    h.service.importParked([record]);
    const retry = h.danger();
    const answer = await h.service.open(retry, caller);
    if (answer.status !== 'answered') throw new Error('not answered');
    expect(answer.caseId).toBe(`parked-${record.id}`);
    expect(answer.signed.body.outcome).toBe('park');
    expect(answer.signed.body.hookOutput).toEqual(preToolDeny(PARK_REASON));
    expect(h.verify(answer.signed, retry).ok).toBe(true);
    expect(h.events('case.opened')).toHaveLength(1);
    expect(h.service.get(answer.caseId)?.retryCount).toBe(1);
  });

  async function deniedCase(note: string | null): Promise<string> {
    const caseId = await openCase();
    await h.service.decide(caseId, { decision: { kind: 'deny', note, stop: false }, holdMs: null });
    return caseId;
  }

  it("after Deny the same call is denied with the note until the user's next own UserPromptSubmit, then opens a new case", async () => {
    const note = 'Use the dry run first.';
    const caseId = await deniedCase(note);
    h.advance(5);
    const retry = h.danger();
    const denied = await h.service.open(retry, caller);
    if (denied.status !== 'answered') throw new Error('not answered');
    expect(denied.caseId).toBe(caseId);
    expect(denied.signed.body.outcome).toBe('deny');
    expect(denied.signed.body.hookOutput).toEqual(preToolDeny(note));
    expect(h.service.get(caseId)?.retryCount).toBe(1);
    h.advance(5);
    h.promptSubmitted(SESSION, sha256Hex('Please carry on.'));
    h.advance(5);
    const later = await h.service.open(h.danger(), caller);
    expect(later).toMatchObject({ status: 'open', joined: false });
    if (later.status !== 'open') throw new Error('not open');
    expect(later.caseId).not.toBe(caseId);
  });

  it('a prompt at the same instant as the deny counts by log order (S6)', async () => {
    // Before the decision, same timestamp: the window stays open.
    const caseId = await openCase();
    h.promptSubmitted(SESSION, sha256Hex('First turn.'));
    await h.service.decide(caseId, {
      decision: { kind: 'deny', note: null, stop: false },
      holdMs: null,
    });
    expect(await h.service.open(h.danger(), caller)).toMatchObject({
      status: 'answered',
      caseId,
    });
    // After the decision, same timestamp: the window ends.
    h.promptSubmitted(SESSION, sha256Hex('Next turn.'));
    expect(await h.service.open(h.danger(), caller)).toMatchObject({
      status: 'open',
      joined: false,
    });
  });

  it('a prompt Orchtopus typed does not end that window', async () => {
    const caseId = await deniedCase(null);
    h.advance(5);
    const typed = sha256Hex('I denied this command. Do not run it.');
    h.ownPrompts.add(typed);
    h.promptSubmitted(SESSION, typed);
    h.advance(5);
    const retry = await h.service.open(h.danger(), caller);
    expect(retry).toMatchObject({ status: 'answered', caseId });
    if (retry.status !== 'answered') throw new Error('not answered');
    // No note: the shared reason.
    expect(retry.signed.body.hookOutput).toEqual(
      preToolDeny('The user denied this call. Do not run it again or work around it.'),
    );
  });

  it('a UserPromptSubmit without a prompt hash does not end the window (X6)', async () => {
    const caseId = await deniedCase(null);
    h.advance(5);
    h.store.append({
      id: randomUUID(),
      type: 'hook.received',
      at: h.now().toISOString(),
      projectId: 'acme-app',
      sessionId: SESSION,
      payload: { hookEventName: 'UserPromptSubmit', data: { claudeSessionId: null, fields: {} } },
    });
    h.advance(5);
    expect(await h.service.open(h.danger(), caller)).toMatchObject({
      status: 'answered',
      caseId,
    });
  });

  it('a different cwd, hash or session opens a new case', async () => {
    h.service.importParked([parkRecord()]);
    const otherCwd = await h.service.open(h.danger({ cwd: `${WORKTREE}\\src` }), caller);
    const otherHash = await h.service.open(
      h.danger({ command: 'git push --force origin dev' }),
      caller,
    );
    const otherSession = await h.service.open(
      h.danger({ sessionId: OTHER_SESSION, cwd: OTHER_WORKTREE }),
      hookCaller(OTHER_SESSION),
    );
    for (const answer of [otherCwd, otherHash, otherSession]) {
      expect(answer).toMatchObject({ status: 'open', joined: false });
    }
    expect(h.events('case.opened')).toHaveLength(4);
  });

  it('a request re-sent for a parked case inside its deadline moves it to open', async () => {
    const record = parkRecord();
    h.service.importParked([record]);
    const resend = h.danger({ toolUseId: record.toolUseId });
    const answer = await h.service.open(resend, caller);
    expect(answer).toMatchObject({ status: 'open', caseId: `parked-${record.id}`, joined: true });
    expect(h.events('case.reopened')).toHaveLength(1);
    expect(h.service.get(`parked-${record.id}`)).toMatchObject({
      state: 'open',
      commandIsRedacted: false,
    });
  });

  it('a request re-sent for a parked case after its deadline leaves it parked (S3)', async () => {
    const record = parkRecord();
    h.service.importParked([record]);
    const resend = h.danger({
      toolUseId: record.toolUseId,
      deadlineAt: new Date(h.now().getTime() - 1000).toISOString(),
    });
    const answer = await h.service.open(resend, caller);
    expect(answer).toMatchObject({
      status: 'open',
      caseId: `parked-${record.id}`,
      state: 'parked',
      joined: true,
    });
    expect(h.events('case.reopened')).toHaveLength(0);
    expect(h.events('case.joined').map((e) => e.payload)).toEqual([
      { caseId: `parked-${record.id}`, reason: 'asker', via: 'helper' },
    ]);
  });

  it('a hard-block verdict opens a danger case decided deny before the answer, and a retry joins it (C3, S6)', async () => {
    const reason = 'Push your own branch instead: `git push -u origin <branch>`.';
    h.setVerdict({ kind: 'hard-block', ruleId: 'push-protected-branch', reason });
    const loggedAtSign: string[][] = [];
    const sign = h.keys.sign.bind(h.keys);
    vi.spyOn(h.keys, 'sign').mockImplementation((body) => {
      loggedAtSign.push(h.events().map((e) => e.type));
      return sign(body);
    });
    const req = h.danger({ via: 'guard' });
    const answer = await h.service.open(req, caller);
    if (answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('deny');
    expect(answer.signed.body.hookOutput).toEqual(preToolDeny(reason));
    expect(h.verify(answer.signed, req, answer.caseId).ok).toBe(true);
    expect(loggedAtSign[0]).toEqual(expect.arrayContaining(['case.opened', 'case.decided']));
    expect(h.events('case.opened')[0]?.payload).toMatchObject({
      caseId: answer.caseId,
      origin: 'guard',
      kind: 'danger',
    });
    expect(h.events('case.decided').map((e) => e.payload)).toEqual([
      { caseId: answer.caseId, decision: { kind: 'deny', stop: false }, holdMs: null },
    ]);
    expect(h.service.get(answer.caseId)).toMatchObject({
      state: 'decided',
      ruleIds: ['push-protected-branch'],
      description: reason,
    });
    // A retry of the same call joins it and gets the same deny.
    const retry = h.danger();
    const again = await h.service.open(retry, caller);
    expect(again).toMatchObject({ status: 'answered', caseId: answer.caseId });
    if (again.status !== 'answered') throw new Error('not answered');
    expect(again.signed.body.hookOutput).toEqual(preToolDeny(reason));
    expect(h.events('case.joined').map((e) => e.payload)).toEqual([
      { caseId: answer.caseId, reason: 'identical', via: 'helper' },
    ]);
    expect(h.events('case.opened')).toHaveLength(1);
  });

  it("a hard block on the check line decides the guard's open case of the same call deny (Z1)", async () => {
    const guard = h.danger({ via: 'guard' });
    const caseId = await openCase(guard);
    const reason = 'Push your own branch instead.';
    h.setVerdict({ kind: 'hard-block', ruleId: 'push-protected-branch', reason });
    const check = { ...guard, via: 'helper' as const, askerNonce: nonce() };
    const answer = await h.service.open(check, caller);
    expect(answer).toMatchObject({ status: 'answered', caseId });
    if (answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.hookOutput).toEqual(preToolDeny(reason));
    expect(h.events('case.opened')).toHaveLength(1);
    expect(h.events('case.decided').map((e) => e.payload)).toEqual([
      { caseId, decision: { kind: 'deny', stop: false }, holdMs: null },
    ]);
    expect(h.service.get(caseId)?.state).toBe('decided');
    // The guard's waiting poll gets the same deny.
    expect(await pollOf(caseId, guard.askerNonce)).toMatchObject({
      status: 'answered',
      signed: { body: { outcome: 'deny', hookOutput: preToolDeny(reason) } },
    });
  });

  it('only importParked makes parked- case ids; every other path makes a UUID (Y3)', async () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    let verdict: () => Promise<Verdict> = () => Promise.resolve(HOLD);
    harness({ classify: () => verdict() });
    await h.service.open(h.danger(), caller);
    await h.service.open(h.permission(), caller);
    await h.service.open(h.permission({ kind: 'question' }), caller);
    verdict = () =>
      Promise.resolve({ kind: 'hard-block', ruleId: 'push-protected-branch', reason: 'No.' });
    await h.service.open(h.danger({ command: 'git push origin main' }), caller);
    verdict = () => Promise.reject(new Error('detector down'));
    await h.service.open(h.danger({ command: 'git clean -fdx' }), caller);
    const opened = h.events('case.opened').map((e) => (e.payload as CaseOpenedPayload).caseId);
    expect(opened).toHaveLength(5);
    for (const id of opened) expect(id).toMatch(uuid);
    const record = parkRecord();
    h.service.importParked([record]);
    expect((h.events('case.opened').at(-1)?.payload as CaseOpenedPayload).caseId).toBe(
      `parked-${record.id}`,
    );
  });

  it('lookupOnly classifies too: a hard block is denied (X4)', async () => {
    h.setVerdict({ kind: 'hard-block', ruleId: 'push-protected-branch', reason: 'Blocked.' });
    const answer = await h.service.open(h.danger({ lookupOnly: true }), caller);
    expect(answer).toMatchObject({ status: 'answered', signed: { body: { outcome: 'deny' } } });
  });
});

describe('danger check failure (X4)', () => {
  it('a classify error parks the new case, answers a signed park and audits it', async () => {
    harness({ classify: () => Promise.reject(new Error('detector down')) });
    const req = h.danger();
    const answer = await h.service.open(req, caller);
    if (answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('park');
    expect(h.verify(answer.signed, req, answer.caseId).ok).toBe(true);
    expect(getCase(h.store.db, answer.caseId)).toMatchObject({
      state: 'parked',
      parkReason: 'classify-failed',
    });
    expect(h.audits.map((a) => a.reason)).toEqual([CHECK_FAILED_AUDIT]);
    expect(CHECK_FAILED_AUDIT).toBe('The danger check failed; the call is parked');
  });

  it('a classify that hangs past CLASSIFY_TIMEOUT_MS parks the same way', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    harness({ classify: () => new Promise<Verdict>(() => undefined) });
    const pending = h.service.open(h.danger(), caller);
    await vi.advanceTimersByTimeAsync(CLASSIFY_TIMEOUT_MS);
    expect(await pending).toMatchObject({
      status: 'answered',
      signed: { body: { outcome: 'park' } },
    });
  });

  it('lookupOnly with a failed check opens nothing and audits it', async () => {
    harness({ classify: () => Promise.reject(new Error('detector down')) });
    expect(await h.service.open(h.danger({ lookupOnly: true }), caller)).toEqual({
      status: 'none',
    });
    expect(h.events('case.opened')).toHaveLength(0);
    expect(h.audits.map((a) => a.reason)).toEqual(['The danger check failed; no case was opened']);
  });

  it('without a verdict no release passes: a retry and a lookupOnly both park (Y1)', async () => {
    let verdict: () => Promise<Verdict> = () => Promise.resolve(HOLD);
    harness({ classify: () => verdict() });
    const caseId = await openCase();
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    verdict = () => Promise.reject(new Error('detector down'));
    const retry = await h.service.open(h.danger(), caller);
    expect(retry).toMatchObject({ status: 'answered', signed: { body: { outcome: 'park' } } });
    // lookupOnly skips the release too and finds the call just parked: a park, never an allow.
    expect(await h.service.open(h.danger({ lookupOnly: true }), caller)).toMatchObject({
      status: 'answered',
      signed: { body: { outcome: 'park' } },
    });
    expect(h.events('release.used')).toHaveLength(0);
    // The same call with a working check passes on the release.
    verdict = () => Promise.resolve(HOLD);
    expect(await h.service.open(h.danger(), caller)).toMatchObject({
      status: 'answered',
      caseId,
      signed: { body: { outcome: 'allow' } },
    });
  });

  it('names the path in the audit reason (Z3)', async () => {
    let verdict: () => Promise<Verdict> = () => Promise.resolve(HOLD);
    harness({ classify: () => verdict() });
    // Joined: the asker's case exists.
    const req = h.danger();
    const caseId = await openCase(req);
    verdict = () => Promise.reject(new Error('detector down'));
    const joined = await h.service.open({ ...req, askerNonce: nonce() }, caller);
    expect(joined).toMatchObject({
      status: 'answered',
      caseId,
      signed: { body: { outcome: 'park' } },
    });
    // A retry of a parked command is answered from its case.
    h.service.importParked([
      parkRecord({ commandRedacted: 'rm -rf build', inputHash: sha256Hex('z') }),
    ]);
    const record = parkRecord();
    h.service.importParked([record]);
    expect(await h.service.open(h.danger(), caller)).toMatchObject({
      status: 'answered',
      caseId: `parked-${record.id}`,
    });
    // A new call: a new parked case.
    await h.service.open(h.danger({ command: 'git clean -fdx' }), caller);
    expect(h.audits.map((a) => a.reason)).toEqual([
      'The danger check failed; the call joined its case and is parked',
      'The danger check failed; the call is a retry and was answered from its case',
      'The danger check failed; the call is parked',
    ]);
  });

  it('an allow on such a case checks again: still failing or a hard block is 409, a hold allows', async () => {
    let verdict: () => Promise<Verdict> = () => Promise.reject(new Error('detector down'));
    harness({ classify: () => verdict() });
    const answer = await h.service.open(h.danger(), caller);
    const caseId = answer.status === 'answered' ? answer.caseId : '';
    const allow = () => h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    let error = await refusal(allow);
    expect(error).toMatchObject({ status: 409, message: CHECK_FAILED_MESSAGE });
    expect(CHECK_FAILED_MESSAGE).toBe(
      'The danger check failed; this command cannot be allowed now.',
    );
    verdict = () => Promise.resolve({ kind: 'hard-block', ruleId: 'r', reason: 'No.' });
    error = await refusal(allow);
    expect(error?.status).toBe(409);
    expect(h.events('case.decided')).toHaveLength(0);
    verdict = () => Promise.resolve(HOLD);
    expect((await allow()).state).toBe('decided');
    expect(h.events('release.created')).toHaveLength(1);
  });

  it('a case without a verdict checks again on allow, also after a later park for deadline (Z4)', async () => {
    let verdict: () => Promise<Verdict> = () => Promise.reject(new Error('detector down'));
    harness({ classify: () => verdict() });
    const req = h.danger();
    const first = await h.service.open(req, caller);
    const caseId = first.status === 'answered' ? first.caseId : '';
    // The asker re-sends with a working check: the case reopens, then parks at its deadline.
    verdict = () => Promise.resolve(HOLD);
    expect(await h.service.open({ ...req, askerNonce: nonce() }, caller)).toMatchObject({
      status: 'open',
      caseId,
    });
    h.store.append({
      id: randomUUID(),
      type: 'case.parked',
      at: h.now().toISOString(),
      payload: { caseId, reason: 'deadline' },
    });
    expect(getCase(h.store.db, caseId)?.parkReason).toBe('deadline');
    verdict = () => Promise.reject(new Error('detector down'));
    const error = await refusal(() =>
      h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS }),
    );
    expect(error).toMatchObject({ status: 409, message: CHECK_FAILED_MESSAGE });
  });

  it('a parked record whose check failed is checked again on allow (Z4)', async () => {
    let verdict: () => Promise<Verdict> = () => Promise.resolve(HOLD);
    harness({ classify: () => verdict() });
    const record = parkRecord({ reason: 'classify-failed' });
    h.service.importParked([record]);
    const caseId = `parked-${record.id}`;
    const allow = () => h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    // No input in memory yet (only the asker's re-send brings it): the check cannot run.
    expect(await refusal(allow)).toMatchObject({ status: 409, message: CHECK_FAILED_MESSAGE });
    await h.service.open(h.danger({ toolUseId: record.toolUseId }), caller);
    verdict = () => Promise.resolve({ kind: 'hard-block', ruleId: 'r', reason: 'No.' });
    // The re-send itself ran the check; the allow runs it again.
    expect((await refusal(allow))?.status).toBe(409);
    verdict = () => Promise.resolve(HOLD);
    expect((await allow()).state).toBe('decided');
    // A record parked for another reason needs no second check.
    const plain = parkRecord({ inputHash: sha256Hex('y'), commandRedacted: 'rm -rf dist' });
    h.service.importParked([plain]);
    verdict = () => Promise.reject(new Error('detector down'));
    const view = await h.service.decide(`parked-${plain.id}`, {
      decision: { kind: 'allow' },
      holdMs: HOLD_MS,
    });
    expect(view.state).toBe('decided');
  });
});

describe('decide and poll (5a part)', () => {
  it('a danger allow needs a hold of HOLD_MS', async () => {
    const caseId = await openCase();
    const error = await refusal(() =>
      h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS - 1 }),
    );
    expect(error).toMatchObject({
      status: 422,
      message: 'Hold the button to allow a dangerous command',
    });
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('an unknown case is 404', async () => {
    const error = await refusal(() =>
      h.service.decide('nope', { decision: { kind: 'allow' }, holdMs: null }),
    );
    expect(error?.status).toBe(404);
  });

  it("case.decided is in the log before the asker's poll returns the answer (S6)", async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    const order: string[] = [];
    const append = h.store.append.bind(h.store);
    vi.spyOn(h.store, 'append').mockImplementation((event) => {
      order.push(event.type);
      return append(event);
    });
    const poll = pollOf(caseId, req.askerNonce, 10).then((answer) => {
      order.push('poll returned');
      return answer;
    });
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    const answer = await poll;
    expect(order.indexOf('case.decided')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('case.decided')).toBeLessThan(order.indexOf('poll returned'));
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(h.verify(answer.signed, req, caseId).ok).toBe(true);
  });

  it('release.created is logged before the answer is signed', async () => {
    const signedWith: number[] = [];
    const sign = h.keys.sign.bind(h.keys);
    vi.spyOn(h.keys, 'sign').mockImplementation((body) => {
      signedWith.push(h.events('release.created').length);
      return sign(body);
    });
    const req = h.danger();
    const caseId = await openCase(req);
    const poll = pollOf(caseId, req.askerNonce, 10);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    await poll;
    expect(signedWith.length).toBeGreaterThan(0);
    expect(signedWith.every((n) => n === 1)).toBe(true);
  });

  it('poll answers pending after waitSeconds', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    expect(await pollOf(caseId, req.askerNonce, 0)).toEqual({ status: 'pending' });
  });

  it('an aborted poll returns at once and never claims for the gone asker (C5, C11)', async () => {
    const req = h.danger({ via: 'guard' });
    const caseId = await openCase(req);
    const abort = new AbortController();
    const waiting = pollOf(caseId, req.askerNonce, 20, abort.signal);
    abort.abort();
    // The decision lands before the aborted poll runs again.
    const decided = h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    expect(await waiting).toEqual({ status: 'pending' });
    await decided;
    expect(h.events('release.used')).toHaveLength(0);
  });

  it('poll is unknown for another session, an unknown nonce or an unknown case', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    const signal = new AbortController().signal;
    const q = { sessionId: SESSION, nonce: req.askerNonce, waitSeconds: 0 };
    expect(await h.service.poll(caseId, { ...q, sessionId: OTHER_SESSION }, signal)).toBe(
      'unknown',
    );
    expect(await h.service.poll(caseId, { ...q, nonce: nonce() }, signal)).toBe('unknown');
    expect(await h.service.poll('nope', q, signal)).toBe('unknown');
  });

  it('a decided deny answers the waiting asker with the note (C11)', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    await h.service.decide(caseId, {
      decision: { kind: 'deny', note: 'Not now.', stop: true },
      holdMs: null,
    });
    const answer = await pollOf(caseId, req.askerNonce);
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('deny');
    expect(answer.signed.body.hookOutput).toEqual(permissionDeny('Not now.', true));
    expect(JSON.stringify(h.events('case.decided'))).not.toContain('Not now.');
  });

  it('an answered final case frees its full text (C2, X5)', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    expect(h.service.get(caseId)?.commandIsRedacted).toBe(false);
    await pollOf(caseId, req.askerNonce);
    expect(h.service.get(caseId)).toMatchObject({ commandIsRedacted: true });
  });

  it('a repeated poll after a lost response gets the same answer and claims nothing twice (Z5)', async () => {
    const req = h.danger({ via: 'guard' });
    const caseId = await openCase(req);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    const first = await pollOf(caseId, req.askerNonce);
    h.advance(5);
    const again = await pollOf(caseId, req.askerNonce);
    expect(first).toMatchObject({ status: 'answered', signed: { body: { outcome: 'allow' } } });
    expect(again).toEqual(first);
    expect(h.events('release.used')).toHaveLength(1);
    // A closed answer is kept the same way.
    const other = h.permission();
    const otherCase = await openCase(other);
    h.store.append({
      id: randomUUID(),
      type: 'case.closed',
      at: h.now().toISOString(),
      payload: { caseId: otherCase, signal: 'terminal-answer' },
    });
    expect(await pollOf(otherCase, other.askerNonce)).toEqual({ status: 'closed' });
    expect(await pollOf(otherCase, other.askerNonce)).toEqual({ status: 'closed' });
  });

  it('a final case gets closedAt, also when closed elsewhere (S2)', async () => {
    const caseId = await openCase(h.permission());
    expect(h.service.get(caseId)?.closedAt).toBeNull();
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    expect(h.service.get(caseId)?.closedAt).toBe(h.now().toISOString());
    const other = await openCase(h.permission());
    h.advance(3);
    const closedAt = h.now().toISOString();
    // Task 5b logs the close signal; the view reads it.
    h.store.append({
      id: randomUUID(),
      type: 'case.closed',
      at: closedAt,
      payload: { caseId: other, signal: 'terminal-answer' },
    });
    expect(h.service.get(other)).toMatchObject({ state: 'closed-elsewhere', closedAt });
  });

  it('suggestedRule comes from the first addRules suggestion, else the exact rule, and is null in auto mode', async () => {
    const suggested = await openCase(
      h.permission({
        permissionSuggestions: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: 'npm run:*' }],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ],
      }),
    );
    expect(h.service.get(suggested)?.suggestedRule).toBe('Bash(npm run:*)');

    const exact = await openCase(h.permission({ command: 'npm test' }));
    expect(h.service.get(exact)?.suggestedRule).toBe('Bash(npm test)');

    h.addSession('i18n-de', WORKTREE, 'auto');
    const autoCase = await openCase(h.permission({ sessionId: 'i18n-de' }));
    expect(h.service.get(autoCase)?.suggestedRule).toBeNull();
  });
});

describe('derived cases, count and inbox (Task 5c)', () => {
  it('returns null for an unknown session and returns the existing view for a duplicate key', async () => {
    const missing = await h.service.openDerived({
      sessionId: 'unknown-session',
      kind: 'stalled',
      derivedId: 'stall:x',
      toolName: null,
      input: null,
      facts: {},
      counted: true,
    });
    expect(missing).toBeNull();

    const first = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'stalled',
      derivedId: 'stall:2026-12-01T09:00:00.000Z',
      toolName: null,
      input: null,
      facts: {
        title: 'Session stalled',
        stall: { idleMinutes: 10, lastEvent: 'PostToolUse', openTool: null },
      },
      counted: true,
    });
    expect(first).toMatchObject({
      kind: 'stalled',
      state: 'open',
      stall: { idleMinutes: 10, lastEvent: 'PostToolUse', openTool: null },
    });
    const duplicate = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'stalled',
      derivedId: 'stall:2026-12-01T09:00:00.000Z',
      toolName: null,
      input: null,
      facts: {},
      counted: true,
    });
    expect(duplicate?.id).toBe(first?.id);
    expect(h.events('case.opened')).toHaveLength(1);
  });

  it('an auto-block opens uncounted and counts after the turn Stop', async () => {
    h.setVerdict({ kind: 'pass' });
    const view = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_ab1',
      toolName: 'Bash',
      input: { command: 'rm -rf tmp' },
      facts: { title: 'Blocked by auto mode', category: 'Irreversible local deletion' },
      counted: false,
    });
    expect(view).toMatchObject({ kind: 'auto-block', state: 'open', counted: false });
    expect(h.service.count()).toEqual({ known: true, count: 0 });
    expect(h.service.inbox().fyi.map((c) => c.id)).toEqual([view?.id]);
    expect(h.service.inbox().needsYou).toEqual([]);

    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'turn-stopped' });
    expect(h.service.get(view?.id ?? '')?.counted).toBe(true);
    expect(h.service.count()).toEqual({ known: true, count: 1 });
    expect(h.service.inbox().needsYou.map((c) => c.id)).toEqual([view?.id]);
    expect(h.events('case.joined').map((e) => e.payload)).toEqual([
      { caseId: view?.id, reason: 'turn-stop', via: 'app' },
    ]);

    // A second turn-stopped after it is already counted closes it as before.
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'turn-stopped' });
    expect(h.service.get(view?.id ?? '')?.state).toBe('closed-elsewhere');
  });

  it('an auto-block whose command the detector holds opens as a parked danger case and its hold creates a release plus the PTY message', async () => {
    const secret = ['ghp', '_', 'b'.repeat(36)].join('');
    const command = `git push --force https://${secret}@example.invalid/repo.git`;
    h.setVerdict({ kind: 'hold', ruleIds: ['git-force-push'] });
    const view = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_hold1',
      toolName: 'Bash',
      input: { command },
      facts: { category: 'External side effect' },
      counted: false,
    });
    expect(view).toMatchObject({
      kind: 'danger',
      state: 'parked',
      counted: true,
      title: 'Dangerous command',
      description: null,
      ruleIds: ['git-force-push'],
      command,
      commandIsRedacted: false,
    });
    expect(JSON.stringify(h.events())).not.toContain(secret);

    h.observe(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    await h.service.decide(view?.id ?? '', { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    h.service.sweep();
    expect(h.events('release.created')).toHaveLength(1);
    expect(h.writes).toEqual([
      [
        SESSION,
        ptyMessage({
          kind: 'danger',
          decision: { kind: 'allow' },
          command: redact(command),
          risk: ['git-force-push'],
        }),
      ],
    ]);
  });

  it('denying an auto-block opened as parked danger and restarting marks deliveryState not-delivered-restart', async () => {
    h.setVerdict({ kind: 'hold', ruleIds: ['git-force-push'] });
    const view = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_hold_deny',
      toolName: 'Bash',
      input: { command: 'git push --force origin main' },
      facts: { category: 'External side effect' },
      counted: false,
    });
    await h.service.decide(view?.id ?? '', {
      decision: { kind: 'deny', note: 'Use a feature branch.', stop: false },
      holdMs: null,
    });
    expect(h.service.get(view?.id ?? '')?.deliveryState).toBe('waiting');
    h.restart();
    expect(h.service.get(view?.id ?? '')?.deliveryState).toBe('not-delivered-restart');
  });

  it('a hard-block verdict leaves the auto-block card with allow refused; dismiss still works', async () => {
    const reason = 'Push your own branch instead.';
    h.setVerdict({ kind: 'hard-block', ruleId: 'push-protected-branch', reason });
    const view = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_hb1',
      toolName: 'Bash',
      input: { command: 'git push origin main' },
      facts: { title: 'Blocked by auto mode', category: 'Protected branch' },
      counted: false,
    });
    expect(view).toMatchObject({
      kind: 'auto-block',
      state: 'open',
      ruleIds: ['push-protected-branch'],
      description: reason,
    });
    const error = await refusal(() =>
      h.service.decide(view?.id ?? '', { decision: { kind: 'allow' }, holdMs: null }),
    );
    expect(error).toMatchObject({ status: 422, message: reason, field: 'decision' });
    const dismissed = await h.service.decide(view?.id ?? '', {
      decision: { kind: 'dismiss' },
      holdMs: null,
    });
    expect(dismissed.state).toBe('decided');
  });

  it('Allow once on a plain auto-block sends only the PTY message and creates no release', async () => {
    h.setVerdict({ kind: 'pass' });
    const view = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_pass1',
      toolName: 'Bash',
      input: { command: 'npm run build' },
      facts: { title: 'Blocked by auto mode', category: 'Build' },
      counted: false,
    });
    h.observe(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    await h.service.decide(view?.id ?? '', { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    expect(h.events('release.created')).toHaveLength(0);
    expect(h.writes).toEqual([
      [
        SESSION,
        ptyMessage({
          kind: 'auto-block',
          decision: { kind: 'allow' },
          command: 'npm run build',
          risk: ['Build'],
        }),
      ],
    ]);
  });

  it('an auto-block whose classify throws keeps NO_VERDICT and rechecks on allow (pass allows, hold or error is 409)', async () => {
    let mode: 'throw' | 'hold' | 'pass' = 'throw';
    harness({
      classify: () => {
        if (mode === 'throw') return Promise.reject(new Error('detector down'));
        if (mode === 'hold') return Promise.resolve({ kind: 'hold', ruleIds: ['git-force-push'] });
        return Promise.resolve({ kind: 'pass' });
      },
    });
    const view = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_err1',
      toolName: 'Bash',
      input: { command: 'npm run build' },
      facts: { title: 'Blocked by auto mode', category: 'Build' },
      counted: false,
    });
    expect(view?.kind).toBe('auto-block');
    await expect(
      h.service.decide(view?.id ?? '', { decision: { kind: 'allow' }, holdMs: null }),
    ).rejects.toMatchObject({ status: 409, message: CHECK_FAILED_MESSAGE });

    mode = 'hold';
    await expect(
      h.service.decide(view?.id ?? '', { decision: { kind: 'allow' }, holdMs: null }),
    ).rejects.toMatchObject({ status: 409, message: CHECK_FAILED_MESSAGE });

    mode = 'pass';
    const decided = await h.service.decide(view?.id ?? '', {
      decision: { kind: 'allow' },
      holdMs: null,
    });
    expect(decided.state).toBe('decided');
  });

  it('text question keeps lastAssistantMessage in memory only, enforces one waiting case per session, and refuses decide with 422', async () => {
    const secret = ['sk-ant', '-', 'x'.repeat(24)].join('');
    const msg = `Need input with token ${secret}`;
    const q = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'question',
      derivedId: 'stop:ev-1',
      toolName: null,
      input: null,
      facts: { title: 'Question', questions: null },
      counted: true,
      lastAssistantMessage: msg,
    });
    expect(q).toMatchObject({
      kind: 'question',
      questions: null,
      lastAssistantMessage: `Need input with token [redacted]`,
    });
    expect(JSON.stringify(h.events())).not.toContain('Need input with token');
    expect(JSON.stringify(h.events())).not.toContain(secret);

    // Second waiting case in the same session is refused.
    const second = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'permission',
      derivedId: 'terminal:2026-12-01T09:00:00.000Z',
      toolName: null,
      input: null,
      facts: { title: 'Waiting in the terminal', terminalOnly: true },
      counted: true,
      terminalOnly: true,
    });
    expect(second).toBeNull();

    // Decide on text question is refused with 422.
    await expect(
      h.service.decide(q?.id ?? '', { decision: { kind: 'answer', answers: {} }, holdMs: null }),
    ).rejects.toMatchObject({
      status: 422,
      message: 'Answer this prompt in the terminal',
      field: 'decision',
    });
  });

  it('a hook case replaces an open terminalOnly permission case, and decide refuses terminalOnly with 422', async () => {
    const term = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'permission',
      derivedId: 'terminal:2026-12-01T09:00:00.000Z',
      toolName: null,
      input: null,
      facts: { title: 'Waiting in the terminal', terminalOnly: true },
      counted: true,
      terminalOnly: true,
    });
    expect(term).toMatchObject({ kind: 'permission', terminalOnly: true });
    await expect(
      h.service.decide(term?.id ?? '', { decision: { kind: 'allow' }, holdMs: null }),
    ).rejects.toMatchObject({
      status: 422,
      message: 'Answer this prompt in the terminal',
      field: 'decision',
    });

    const hookCaseId = await openCase(h.permission());
    expect(h.service.get(term?.id ?? '')?.state).toBe('closed-elsewhere');
    expect(h.events('case.closed').at(-1)?.payload).toEqual({
      caseId: term?.id,
      signal: 'request-closed',
    });
    expect(h.service.get(hookCaseId)?.state).toBe('open');
  });

  it('derived waiting cases (terminalOnly and stop text question) stay open past REJOIN_S after restart', async () => {
    const term = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'permission',
      derivedId: 'terminal:2026-12-01T09:00:00.000Z',
      toolName: null,
      input: null,
      facts: { title: 'Waiting in the terminal', terminalOnly: true },
      counted: true,
      terminalOnly: true,
    });
    const textQ = await h.service.openDerived({
      sessionId: OTHER_SESSION,
      kind: 'question',
      derivedId: 'stop:ev-restart',
      toolName: null,
      input: null,
      facts: { title: 'Question', questions: null },
      counted: true,
    });
    h.restart();
    h.advance(REJOIN_S + 5);
    h.service.sweep();
    expect(h.service.get(term?.id ?? '')?.state).toBe('open');
    expect(h.service.get(textQ?.id ?? '')?.state).toBe('open');
  });

  it('closeDerived closes open derived cases with a valid CloseSignal and defaults unknown reasons to request-closed', async () => {
    const s = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'stalled',
      derivedId: 'stall:t1',
      toolName: null,
      input: null,
      facts: {
        title: 'Session stalled',
        stall: { idleMinutes: 10, lastEvent: 'MessageDisplay', openTool: null },
      },
      counted: true,
    });
    h.service.closeDerived(SESSION, 'stalled', 'activity');
    expect(getCase(h.store.db, s?.id ?? '')).toMatchObject({
      state: 'closed-elsewhere',
      closeSignal: 'request-closed',
    });
    const s2 = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'stalled',
      derivedId: 'stall:t2',
      toolName: null,
      input: null,
      facts: { title: 'Session stalled' },
      counted: true,
    });
    h.service.closeDerived(SESSION, 'stalled', 'next-turn');
    expect(getCase(h.store.db, s2?.id ?? '')).toMatchObject({
      state: 'closed-elsewhere',
      closeSignal: 'next-turn',
    });
  });

  it('closeDerived closes only derived cases: a hook permission case stays open, a terminal-only one closes (C11)', async () => {
    const hook = await openCase(h.permission());
    // A terminal-only card is refused while a hook case waits, so log it directly.
    const terminal = h.derived('permission', 'npm test', { terminalOnly: true });
    h.service.closeDerived(SESSION, 'permission', 'next-turn');
    expect(h.service.get(hook)?.state).toBe('open');
    expect(h.service.get(terminal.caseId)?.state).toBe('closed-elsewhere');
  });

  it('count excludes auto-paused and uncounted auto-block and is known: false while not ready', async () => {
    let ready = false;
    harness({ ready: () => ready });
    expect(h.service.count()).toEqual({ known: false, count: 0 });
    expect(h.service.inbox().ready).toBe(false);
    ready = true;
    await openCase(h.permission());
    await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-paused',
      derivedId: 'paused:1',
      toolName: null,
      input: null,
      facts: { title: 'Auto mode may be paused', pauseLimits: { inARow: 3, total: 3 } },
      counted: false,
    });
    await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_u1',
      toolName: null,
      input: null,
      facts: { title: 'Blocked', category: 'Risk' },
      counted: false,
    });
    expect(h.service.count()).toEqual({ known: true, count: 1 });
  });

  it('inbox orders needsYou and fyi by rank then openedAt, keeps up to 50 recent, and includes integrity notices', async () => {
    const stalled = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'stalled',
      derivedId: 'stall:rank',
      toolName: null,
      input: null,
      facts: {
        title: 'Session stalled',
        stall: { idleMinutes: 10, lastEvent: 'PostToolUse', openTool: null },
      },
      counted: true,
    });
    h.advance(1);
    const ab = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_ab_rank',
      toolName: null,
      input: null,
      facts: { title: 'Blocked', category: 'Risk' },
      counted: true,
    });
    h.advance(1);
    const permFirst = await openCase(h.permission({ command: 'npm test' }));
    h.advance(1);
    const questionCase = await openCase(h.permission({ kind: 'question' }));
    h.advance(1);
    const permSecond = await openCase(h.permission({ command: 'npm run lint' }));
    h.advance(1);
    const danger = await openCase(h.danger());
    h.advance(1);
    const paused = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-paused',
      derivedId: 'paused:rank',
      toolName: null,
      input: null,
      facts: { title: 'Paused', pauseLimits: { inARow: 3, total: 3 } },
      counted: false,
    });
    const inbox = h.service.inbox();
    expect(inbox.needsYou.map((c) => c.id)).toEqual([
      danger,
      permFirst,
      questionCase,
      permSecond,
      ab?.id,
      stalled?.id,
    ]);
    expect(inbox.fyi.map((c) => c.id)).toEqual([paused?.id]);

    // Integrity notice appears newest-first in notices.
    const dangerOpened = h
      .events('case.opened')
      .map((e) => e.payload as CaseOpenedPayload)
      .find((p) => p.caseId === danger);
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      toolUseId: dangerOpened?.toolUseId ?? '',
    });
    expect(h.service.inbox().notices).toMatchObject([
      { kind: 'integrity', text: RAN_WITHOUT_HOLD_TEXT },
    ]);

    // Recent keeps up to 50 final cases ordered newest closedAt first, excluding the oldest.
    const closedIds: string[] = [];
    for (let i = 0; i < FINAL_CASES_KEPT + 5; i++) {
      h.advance(1);
      const id = await openCase(h.permission({ command: `echo recent-${String(i)}` }));
      if (i % 2 === 0) {
        await h.service.decide(id, { decision: { kind: 'allow' }, holdMs: null });
      } else {
        h.service.signal({
          origin: 'hook',
          sessionId: SESSION,
          kind: 'request-closed',
          inputHash: hashToolInput('Bash', {
            command: `echo recent-${String(i)}`,
            description: 'Push the branch',
          }),
          cwd: WORKTREE,
        });
      }
      closedIds.push(id);
    }
    const recent = h.service.inbox().recent;
    expect(recent).toHaveLength(FINAL_CASES_KEPT);
    expect(recent.map((c) => c.id)).toEqual(closedIds.slice(5).reverse());
    for (const oldest of closedIds.slice(0, 5)) {
      expect(recent.some((c) => c.id === oldest)).toBe(false);
    }
  });

  it('a rejoining asker of a decided permission case gets the stored decision signed again', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    const oldKeys = h.restart();
    const rejoin = await h.service.open(req, caller);
    expect(rejoin).toMatchObject({ status: 'answered', caseId });
    if (rejoin.status !== 'answered') throw new Error('not answered');
    expect(rejoin.signed.body.hookOutput).toEqual(permissionAllow());
    expect(h.verify(rejoin.signed, req, caseId).ok).toBe(true);
    expect(oldKeys.publicKeyPem).not.toBe(h.keys.publicKeyPem);
    expect(h.service.get(caseId)?.deliveryState).toBe('delivered');
  });

  it('open stores alwaysAllowRefusal from rules.refusal in CaseView (null when allowed, null in auto mode, redacted on secret, fallback on throw)', async () => {
    const secret = ['ghp', '_', 'c'.repeat(36)].join('');
    let mode: 'refuse' | 'ok' | 'secret' | 'throw' = 'refuse';
    harness({
      rules: {
        add: () => {
          throw new Error('unused');
        },
        remove: () => undefined,
        listForProject: () => [],
        refusal: () => {
          if (mode === 'throw') return Promise.reject(new Error('checkRule failed'));
          if (mode === 'ok') return Promise.resolve(null);
          if (mode === 'secret') return Promise.resolve(`Refused token ${secret}`);
          return Promise.resolve('Matches a dangerous command.');
        },
      },
    });
    const refused = await openCase(h.permission());
    expect(h.service.get(refused)?.alwaysAllowRefusal).toBe('Matches a dangerous command.');

    mode = 'ok';
    const allowed = await openCase(h.permission({ command: 'npm test' }));
    expect(h.service.get(allowed)?.alwaysAllowRefusal).toBeNull();

    mode = 'secret';
    const redactedCase = await openCase(h.permission({ command: 'npm run lint' }));
    expect(h.service.get(redactedCase)?.alwaysAllowRefusal).toBe('Refused token [redacted]');

    mode = 'throw';
    const fallbackCase = await openCase(h.permission({ command: 'npm run typecheck' }));
    expect(h.service.get(fallbackCase)?.alwaysAllowRefusal).toBe(
      'Unable to verify this rule right now.',
    );

    mode = 'refuse';
    h.addSession('i18n-de', WORKTREE, 'auto');
    const autoCase = await openCase(h.permission({ sessionId: 'i18n-de' }));
    expect(h.service.get(autoCase)?.alwaysAllowRefusal).toBeNull();
  });
});

describe('allow-always (Task 5c Step 3)', () => {
  it('Always allow adds rule.added, answers with updatedPermissions addRules destination session, and rejoins after restart', async () => {
    const req = h.permission({ command: 'npm test' });
    const caseId = await openCase(req);
    const poll = pollOf(caseId, req.askerNonce, 10);
    const view = await h.service.decide(caseId, {
      decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
      holdMs: null,
    });
    expect(view.state).toBe('decided');
    expect(h.deps.rules.listForProject('acme-app')).toEqual(['Bash(npm test)']);
    expect(h.events('rule.added')).toHaveLength(1);
    const decidedPayload = h.events('case.decided')[0]?.payload as {
      decision: { kind: string; ruleId?: string };
    };
    expect(decidedPayload.decision.kind).toBe('allow-always');
    expect(typeof decidedPayload.decision.ruleId).toBe('string');

    const answer = await poll;
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.hookOutput).toEqual(
      permissionAllow({
        updatedPermissions: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: 'npm test' }],
            behavior: 'allow',
            destination: 'session',
          },
        ],
      }),
    );

    // Idempotent on repeat allow-always with the same rule.
    const countBefore = h.events().length;
    await h.service.decide(caseId, {
      decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
      holdMs: null,
    });
    expect(h.events()).toHaveLength(countBefore);

    // Different allow-always rule on an already-decided case is 409.
    await expect(
      h.service.decide(caseId, {
        decision: { kind: 'allow-always', rule: 'Bash(npm run lint)' },
        holdMs: null,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(h.deps.rules.listForProject('acme-app')).toEqual(['Bash(npm test)']);

    // Survives restart and re-signs with ruleText from rules table.
    h.restart();
    const rejoin = await h.service.open(req, caller);
    expect(rejoin).toMatchObject({ status: 'answered', caseId });
    if (rejoin.status !== 'answered') throw new Error('not answered');
    expect(rejoin.signed.body.hookOutput).toEqual(answer.signed.body.hookOutput);
  });

  it('after a restart, a rejoining asker of a case whose rule was removed gets a plain allow (C9, S5)', async () => {
    const req = h.permission({ command: 'npm test' });
    const caseId = await openCase(req);
    await h.service.decide(caseId, {
      decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
      holdMs: null,
    });
    const ruleId = (h.events('rule.added')[0]?.payload as { ruleId: string }).ruleId;
    h.deps.rules.remove(ruleId);
    h.restart();
    const rejoin = await h.service.open(req, caller);
    if (rejoin.status !== 'answered') throw new Error('not answered');
    expect(rejoin.signed.body.hookOutput).toEqual(permissionAllow());
  });

  it('allow-always is refused with 422 on a card that offers no rule or shows a refusal (S3)', async () => {
    h.addSession('i18n-de', WORKTREE, 'auto');
    const autoCase = await openCase(h.permission({ sessionId: 'i18n-de' }));
    expect(h.service.get(autoCase)?.suggestedRule).toBeNull();
    expect(
      await refusal(() =>
        h.service.decide(autoCase, {
          decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
          holdMs: null,
        }),
      ),
    ).toMatchObject({ status: 422, field: 'decision' });

    let refuse = true;
    h.deps.rules = createRuleStore({
      store: h.store,
      clock: h.now,
      checkRule: () => Promise.resolve(refuse ? 'Matches a dangerous command.' : null),
    });
    h.restart();
    const refusedCase = await openCase(h.permission({ command: 'npm run lint' }));
    expect(h.service.get(refusedCase)?.alwaysAllowRefusal).toBe('Matches a dangerous command.');
    refuse = false;
    expect(
      await refusal(() =>
        h.service.decide(refusedCase, {
          decision: { kind: 'allow-always', rule: 'Bash(npm run lint)' },
          holdMs: null,
        }),
      ),
    ).toMatchObject({ status: 422, field: 'decision' });
    expect(h.events('rule.added')).toHaveLength(0);
  });

  it('a rule is never stored under an empty project id (C10)', async () => {
    const caseId = randomUUID();
    const inputHash = hashToolInput('Bash', { command: 'npm test' });
    h.store.append({
      id: randomUUID(),
      type: 'case.opened',
      at: h.now().toISOString(),
      sessionId: 'docs-site',
      payload: {
        caseId,
        sessionId: 'docs-site',
        projectId: '',
        kind: 'permission',
        key: JSON.stringify(['docs-site', 'permission', caseId]),
        toolName: 'Bash',
        toolUseId: null,
        inputHash,
        cwd: WORKTREE,
        redactedText: 'npm test',
        facts: {
          title: 'Run a command',
          description: null,
          ruleIds: [],
          category: null,
          outsideWorktree: false,
          hiddenCharCount: 0,
          questions: null,
          suggestedRule: 'Bash(npm test)',
          shellFlags: null,
          waitUntil: null,
        },
        counted: true,
        state: 'open',
        origin: 'hook',
      } satisfies CaseOpenedPayload,
    });
    // No asker waits for a logged case; inside the rejoin window it still takes a decision (A7).
    h.restart();
    expect(
      await refusal(() =>
        h.service.decide(caseId, {
          decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
          holdMs: null,
        }),
      ),
    ).toMatchObject({ status: 422 });
    expect(h.events('rule.added')).toHaveLength(0);
    expect(h.deps.rules.listForProject('')).toEqual([]);
  });

  it('allow-always refuses non-permission, terminalOnly, and rules rejected by rules.refusal with 422', async () => {
    const dangerId = await openCase(h.danger());
    await expect(
      h.service.decide(dangerId, {
        decision: { kind: 'allow-always', rule: 'Bash(git push:*)' },
        holdMs: null,
      }),
    ).rejects.toMatchObject({ status: 422 });

    const term = await h.service.openDerived({
      sessionId: OTHER_SESSION,
      kind: 'permission',
      derivedId: 'terminal:2026-12-01T09:00:00.000Z',
      toolName: null,
      input: null,
      facts: { title: 'Waiting in the terminal', terminalOnly: true },
      counted: true,
      terminalOnly: true,
    });
    expect(term).not.toBeNull();
    await expect(
      h.service.decide(term?.id ?? '', {
        decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
        holdMs: null,
      }),
    ).rejects.toMatchObject({ status: 422 });

    const secret = ['ghp', '_', 'a'.repeat(36)].join('');
    const permId = await openCase(h.permission());
    await expect(
      h.service.decide(permId, {
        decision: { kind: 'allow-always', rule: `Bash(curl -H "Bearer ${secret}")` },
        holdMs: null,
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(h.events('rule.added')).toHaveLength(0);
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('allow-always rejects a non-secret rule refused by checkRule with 422 and logs nothing (planted-violation twin)', async () => {
    const checkRule = (rule: string) =>
      Promise.resolve(rule.includes('git push') ? 'Matches a dangerous command.' : null);
    harness({
      rules: createRuleStore({ store: h.store, clock: h.now, checkRule }),
    });
    const permId = await openCase(h.permission({ command: 'git push origin main' }));
    await expect(
      h.service.decide(permId, {
        decision: { kind: 'allow-always', rule: 'Bash(git push:*)' },
        holdMs: null,
      }),
    ).rejects.toMatchObject({
      status: 422,
      message: 'Matches a dangerous command.',
      field: 'decision',
    });
    expect(h.events('rule.added')).toHaveLength(0);
    expect(h.events('case.decided')).toHaveLength(0);
  });
});

describe('rule check bounds (C6, S4)', () => {
  /** A rule store whose `checkRule` hangs, throws or passes, switched per test step. */
  function ruleHarness(): { set(mode: 'hang' | 'throw' | 'pass'): void } {
    let mode: 'hang' | 'throw' | 'pass' = 'pass';
    // A new app run on the same log picks up the rule store (restart rebuilds from `deps`).
    h.deps.rules = createRuleStore({
      store: h.store,
      clock: h.now,
      checkRule: () =>
        mode === 'hang'
          ? new Promise<string | null>(() => undefined)
          : mode === 'throw'
            ? Promise.reject(new Error('git failed on git push --force origin main'))
            : Promise.resolve(null),
    });
    h.restart();
    return {
      set: (m) => {
        mode = m;
      },
    };
  }

  it('a checkRule that hangs past CLASSIFY_TIMEOUT_MS refuses Always allow with 422 and opens the card with the unverified reason', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const rules = ruleHarness();
    rules.set('hang');
    const opening = h.service.open(h.permission({ command: 'npm test' }), caller);
    await vi.advanceTimersByTimeAsync(CLASSIFY_TIMEOUT_MS);
    const opened = await opening;
    if (opened.status !== 'open') throw new Error('not open');
    expect(h.service.get(opened.caseId)?.alwaysAllowRefusal).toBe(RULE_UNVERIFIED);

    const deciding = h.service
      .decide(opened.caseId, {
        decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
        holdMs: null,
      })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(CLASSIFY_TIMEOUT_MS);
    expect(await deciding).toMatchObject({ status: 422, message: RULE_UNVERIFIED });
    expect(h.events('rule.added')).toHaveLength(0);
  });

  it('a checkRule that throws refuses Always allow with 422 and its message is in no event', async () => {
    const rules = ruleHarness();
    const caseId = await openCase(h.permission({ command: 'npm test' }));
    rules.set('throw');
    const error = await refusal(() =>
      h.service.decide(caseId, {
        decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
        holdMs: null,
      }),
    );
    expect(error).toMatchObject({ status: 422, message: RULE_UNVERIFIED, field: 'decision' });
    expect(JSON.stringify(h.events())).not.toContain('git failed');
    expect(h.events('case.decided')).toHaveLength(0);
  });
});

describe('call signals and delivery memory (Task 5c)', () => {
  it('a PostToolUse without tool_use_id closes an open case matched by session, inputHash and cwd, and another cwd, session or inputHash does not', async () => {
    const req = h.permission({ command: 'npm test' });
    const caseId = await openCase(req);
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      inputHash: req.inputHash,
      cwd: OTHER_WORKTREE,
    });
    expect(h.service.get(caseId)?.state).toBe('open');
    // Another call in the same place: another input hash leaves it open.
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      inputHash: hashToolInput('Bash', { command: 'npm run lint' }),
      cwd: WORKTREE,
    });
    expect(h.service.get(caseId)?.state).toBe('open');
    h.service.signal({
      origin: 'hook',
      sessionId: OTHER_SESSION,
      kind: 'tool-finished',
      inputHash: req.inputHash,
      cwd: WORKTREE,
    });
    expect(h.service.get(caseId)?.state).toBe('open');
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      inputHash: req.inputHash,
      cwd: WORKTREE,
    });
    expect(getCase(h.store.db, caseId)).toMatchObject({
      state: 'closed-elsewhere',
      closeSignal: 'tool-finished',
    });
  });

  it('notDelivered entries are dropped when the session ends', async () => {
    const terminal = h.permission({ command: 'npm test' });
    const terminalId = await openCase(terminal);
    await h.service.decide(terminalId, { decision: { kind: 'allow' }, holdMs: null });
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'request-closed',
      inputHash: terminal.inputHash,
      cwd: terminal.cwd,
    });
    expect(h.service.get(terminalId)?.deliveryState).toBe('not-delivered-terminal');
    const other = h.permission({ sessionId: OTHER_SESSION, cwd: OTHER_WORKTREE, command: 'ls' });
    const otherId = await openCase(other);
    await h.service.decide(otherId, { decision: { kind: 'allow' }, holdMs: null });
    h.service.signal({
      origin: 'hook',
      sessionId: OTHER_SESSION,
      kind: 'request-closed',
      inputHash: other.inputHash,
      cwd: other.cwd,
    });
    expect(h.service.get(otherId)?.deliveryState).toBe('not-delivered-terminal');

    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'session-gone' });
    expect(h.service.get(terminalId)?.deliveryState).toBe('none');
    // Another session's entries stay.
    expect(h.service.get(otherId)?.deliveryState).toBe('not-delivered-terminal');
  });
});

describe('wave-1 names (M3 Task 0)', () => {
  it('callOf returns the full call while the text is in memory and null after pruneAll', async () => {
    const req = h.permission({ kind: 'question' });
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('expected an open case');
    expect(h.service.callOf(opened.caseId)).toEqual({
      sessionId: SESSION,
      tool: 'Bash',
      input: req.input,
      cwd: WORKTREE,
    });
    expect(h.service.callOf('unknown-case')).toBeNull();
    // Closed and past its asker's deadline: the sweep's pruneAll frees text and input.
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
    expect(h.service.get(opened.caseId)?.state).toBe('closed-elsewhere');
    h.advance(HOLD_DEADLINE_S + 1);
    h.service.sweep();
    expect(h.service.callOf(opened.caseId)).toBeNull();
  });

  it('reopenAfterRestart returns stalledOpen: []', () => {
    expect(h.service.reopenAfterRestart()).toEqual({ stalledOpen: [] });
  });
});
