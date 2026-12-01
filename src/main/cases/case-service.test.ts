import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { caseKeyString, type Verdict } from '../../shared/cases';
import type { CaseOpenedPayload } from '../../shared/events';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { PARK_COMMAND_MAX, PARK_REASON, type ParkRecord } from '../../shared/park-record';
import { TRUNCATED_MARKER } from '../../shared/wire-values';
import { HttpError } from '../api/router';
import { hookCaller, UI_CALLER } from '../api/testing';
import { getCase } from '../store/projections';
import { HOLD_MS } from '../timings';
import { CHECK_FAILED_AUDIT, CHECK_FAILED_MESSAGE, CLASSIFY_TIMEOUT_MS } from './case-service';
import { permissionDeny, preToolDeny } from './hook-output';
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

describe('open', () => {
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

  it('methods of Tasks 5b and 5c are not implemented yet (S4)', async () => {
    await expect(h.service.sendAgain('x', null)).rejects.toThrow('not implemented: Task 5b');
    await expect(
      h.service.openDerived({
        sessionId: SESSION,
        kind: 'stalled',
        derivedId: 'stall:x',
        toolName: null,
        input: null,
        facts: {},
        counted: true,
      }),
    ).rejects.toThrow('not implemented: Task 5c');
    expect(() => {
      h.service.sweep();
    }).toThrow('not implemented');
    expect(() => h.service.count()).toThrow('not implemented');
    expect(() => h.service.inbox()).toThrow('not implemented');
  });
});
