import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { caseKeyString } from '../../shared/cases';
import type { CaseOpenedPayload } from '../../shared/events';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { PARK_REASON, type ParkRecord } from '../../shared/park-record';
import { HttpError } from '../api/router';
import { hookCaller, UI_CALLER } from '../api/testing';
import { getCase } from '../store/projections';
import { HOLD_MS } from '../timings';
import { preToolDeny } from './hook-output';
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
  h.close();
});

const caller = hookCaller(SESSION);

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
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    expect(JSON.stringify(h.events())).not.toContain(secret);
    expect(h.service.get(opened.caseId)).toMatchObject({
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
      expect.objectContaining({ route: 'POST /v1/cases', presented: 'hook', sessionId: SESSION }),
    ]);
    expect(h.events('case.opened')).toHaveLength(0);
  });

  it('a commandFull that does not match input is refused the same way', async () => {
    const req = { ...h.danger({ command: 'git push --force' }), commandFull: 'npm test' };
    const error = await refusal(() => h.service.open(req, caller));
    expect(error?.status).toBe(422);
    expect(h.events('audit.refused')).toHaveLength(1);
    expect(h.events('case.opened')).toHaveLength(0);
  });

  it('a shell call without a command is refused with 422 and audit.refused', async () => {
    const req = h.danger({ input: { description: 'no command' } });
    const error = await refusal(() => h.service.open(req, caller));
    expect(error?.status).toBe(422);
    expect(h.events('audit.refused')).toHaveLength(1);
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
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    expect(h.service.get(opened.caseId)?.command).toBe('C:\\work\\acme-app\\report-export.js');
    // The same hash with another input is refused.
    const other = { ...req, input: { ...fixture.tool_input, new_string: "'xml'" } };
    expect((await refusal(() => h.service.open(other, caller)))?.status).toBe(422);
  });

  it('a hook token of another session is 403 with audit.refused and opens nothing', async () => {
    const error = await refusal(() => h.service.open(h.danger(), hookCaller(OTHER_SESSION)));
    expect(error?.status).toBe(403);
    expect(h.events('audit.refused')).toHaveLength(1);
    expect(h.events('case.opened')).toHaveLength(0);
    expect((await refusal(() => h.service.open(h.danger(), UI_CALLER)))?.status).toBe(403);
  });

  it('a rejoin whose input differs from the stored hash is refused', async () => {
    const req = h.danger();
    await h.service.open(req, caller);
    const command = 'git push --force origin release';
    const changed = {
      ...req,
      input: { command, description: 'Push the branch' },
      inputHash: hashToolInput('Bash', { command, description: 'Push the branch' }),
      commandFull: command,
      askerNonce: nonce(),
    };
    expect((await refusal(() => h.service.open(changed, caller)))?.status).toBe(422);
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

  it("after Deny the same call is denied with the note until the user's next own UserPromptSubmit, then opens a new case", async () => {
    const req = h.danger();
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    const note = 'Use the dry run first.';
    await h.service.decide(opened.caseId, {
      decision: { kind: 'deny', note, stop: false },
      holdMs: null,
    });
    h.advance(5);
    const retry = h.danger();
    const denied = await h.service.open(retry, caller);
    if (denied.status !== 'answered') throw new Error('not answered');
    expect(denied.caseId).toBe(opened.caseId);
    expect(denied.signed.body.outcome).toBe('deny');
    expect(denied.signed.body.hookOutput).toEqual(preToolDeny(note));
    expect(h.service.get(opened.caseId)?.retryCount).toBe(1);
    h.advance(5);
    h.promptSubmitted(SESSION, sha256Hex('Please carry on.'));
    h.advance(5);
    const later = await h.service.open(h.danger(), caller);
    expect(later).toMatchObject({ status: 'open', joined: false });
    if (later.status !== 'open') throw new Error('not open');
    expect(later.caseId).not.toBe(opened.caseId);
  });

  it('a prompt Orchtopus typed does not end that window', async () => {
    const opened = await h.service.open(h.danger(), caller);
    if (opened.status !== 'open') throw new Error('not open');
    await h.service.decide(opened.caseId, {
      decision: { kind: 'deny', note: null, stop: false },
      holdMs: null,
    });
    h.advance(5);
    const typed = sha256Hex('I denied this command. Do not run it.');
    h.ownPrompts.add(typed);
    h.promptSubmitted(SESSION, typed);
    h.advance(5);
    const retry = await h.service.open(h.danger(), caller);
    expect(retry).toMatchObject({ status: 'answered', caseId: opened.caseId });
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

  it('a hard-block verdict is denied with its reason and opens no case', async () => {
    h.setVerdict({
      kind: 'hard-block',
      ruleId: 'push-protected-branch',
      reason: 'Push your own branch instead.',
    });
    const req = h.danger();
    const answer = await h.service.open(req, caller);
    if (answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('deny');
    expect(answer.signed.body.hookOutput).toEqual(preToolDeny('Push your own branch instead.'));
    expect(h.events('case.opened')).toHaveLength(0);
  });
});

describe('decide and poll (5a part)', () => {
  it('a danger allow needs a hold of HOLD_MS', async () => {
    const opened = await h.service.open(h.danger(), caller);
    if (opened.status !== 'open') throw new Error('not open');
    const error = await refusal(() =>
      h.service.decide(opened.caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS - 1 }),
    );
    expect(error?.status).toBe(422);
    expect(h.events('case.decided')).toHaveLength(0);
  });

  it('an unknown case is 404', async () => {
    const error = await refusal(() =>
      h.service.decide('nope', { decision: { kind: 'allow' }, holdMs: null }),
    );
    expect(error?.status).toBe(404);
  });

  it("case.decided is in the log before the asker's poll returns the answer", async () => {
    const req = h.permission();
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    let decidedAtAnswer = -1;
    const poll = h.service
      .poll(
        opened.caseId,
        { sessionId: SESSION, nonce: req.askerNonce, waitSeconds: 10 },
        new AbortController().signal,
      )
      .then((answer) => {
        decidedAtAnswer = h.events('case.decided').length;
        return answer;
      });
    await h.service.decide(opened.caseId, { decision: { kind: 'allow' }, holdMs: null });
    const answer = await poll;
    expect(decidedAtAnswer).toBe(1);
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(h.verify(answer.signed, req, opened.caseId).ok).toBe(true);
  });

  it('release.created is logged before the answer is signed', async () => {
    const signedWith: number[] = [];
    const sign = h.keys.sign.bind(h.keys);
    vi.spyOn(h.keys, 'sign').mockImplementation((body) => {
      signedWith.push(h.events('release.created').length);
      return sign(body);
    });
    const req = h.danger();
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    const poll = h.service.poll(
      opened.caseId,
      { sessionId: SESSION, nonce: req.askerNonce, waitSeconds: 10 },
      new AbortController().signal,
    );
    await h.service.decide(opened.caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    await poll;
    expect(signedWith.length).toBeGreaterThan(0);
    expect(signedWith.every((n) => n === 1)).toBe(true);
  });

  it('poll answers pending after waitSeconds and stops when aborted', async () => {
    const req = h.permission();
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    const q = { sessionId: SESSION, nonce: req.askerNonce, waitSeconds: 0 };
    expect(await h.service.poll(opened.caseId, q, new AbortController().signal)).toEqual({
      status: 'pending',
    });
    const abort = new AbortController();
    const waiting = h.service.poll(opened.caseId, { ...q, waitSeconds: 20 }, abort.signal);
    abort.abort();
    expect(await waiting).toEqual({ status: 'pending' });
  });

  it('poll is unknown for another session, an unknown nonce or an unknown case', async () => {
    const req = h.permission();
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    const signal = new AbortController().signal;
    const q = { sessionId: SESSION, nonce: req.askerNonce, waitSeconds: 0 };
    expect(await h.service.poll(opened.caseId, { ...q, sessionId: OTHER_SESSION }, signal)).toBe(
      'unknown',
    );
    expect(await h.service.poll(opened.caseId, { ...q, nonce: nonce() }, signal)).toBe('unknown');
    expect(await h.service.poll('nope', q, signal)).toBe('unknown');
  });

  it('a decided deny answers the waiting asker with the note', async () => {
    const req = h.permission();
    const opened = await h.service.open(req, caller);
    if (opened.status !== 'open') throw new Error('not open');
    await h.service.decide(opened.caseId, {
      decision: { kind: 'deny', note: 'Not now.', stop: true },
      holdMs: null,
    });
    const answer = await h.service.poll(
      opened.caseId,
      { sessionId: SESSION, nonce: req.askerNonce, waitSeconds: 0 },
      new AbortController().signal,
    );
    if (answer === 'unknown' || answer.status !== 'answered') throw new Error('not answered');
    expect(answer.signed.body.outcome).toBe('deny');
    expect(JSON.stringify(h.events('case.decided'))).not.toContain('Not now.');
  });

  it('a final case gets closedAt', async () => {
    const opened = await h.service.open(h.permission(), caller);
    if (opened.status !== 'open') throw new Error('not open');
    expect(h.service.get(opened.caseId)?.closedAt).toBeNull();
    await h.service.decide(opened.caseId, { decision: { kind: 'allow' }, holdMs: null });
    expect(h.service.get(opened.caseId)?.closedAt).toBe(h.now().toISOString());
  });

  it('methods of Tasks 5b and 5c are not implemented yet', () => {
    expect(() => {
      h.service.sweep();
    }).toThrow('not implemented');
    expect(() => h.service.count()).toThrow('not implemented');
    expect(() => h.service.inbox()).toThrow('not implemented');
  });
});
