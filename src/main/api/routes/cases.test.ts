import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxView, OpenCaseRequest } from '../../../shared/api-types';
import type { Verdict } from '../../../shared/cases';
import { verifyAnswer, verifyVerdict } from '../../../shared/decision-signing';
import { hashToolInput } from '../../../shared/hash';
import { createCaseService, HOLD_MESSAGE } from '../../cases/case-service';
import { createPtyDelivery } from '../../cases/pty-delivery';
import { createRuleStore } from '../../cases/rules';
import { memoryKeys, nonce } from '../../cases/testing';
import { HOLD_DEADLINE_S, HOLD_MS } from '../../timings';
import { openStore, readEvents, type Store } from '../../store/event-log';
import { makeTempDir, type TempDir } from '../../store/testing';
import { createAuditWriter } from '../audit';
import { startTestApi, type TestApi } from '../testing';
import { createCaseRoutes } from './cases';

const PROJECT = 'acme-app';
const SESSION = 'upload-fix';
const OTHER_SESSION = 'report-export';
const WORKTREE = 'C:\\work\\acme-app\\.claude\\worktrees\\upload-fix';
const OTHER_WORKTREE = 'C:\\work\\acme-app\\.claude\\worktrees\\report-export';

let temp: TempDir;
let store: Store;
let api: TestApi;
let ms: number;
let keys: ReturnType<typeof memoryKeys>;
let cases: ReturnType<typeof createCaseService>;
/** Each poll the answer route starts: its query, its abort signal and when it settled. */
let polls: {
  q: { waitSeconds: number };
  signal: AbortSignal;
  settledAt: number | null;
}[];
/** The one command `classify` passes. */
const SAFE_COMMAND = 'npm run build';
/** When set, `classify` rejects with this error. */
let classifyFails: Error | null;
let observedState: { state: string; status: string; waitingFor: string | null } | 'unknown';

const clock = () => new Date(ms);

function addSession(id: string, worktree: string): void {
  store.append({
    id: randomUUID(),
    type: 'session.created',
    at: clock().toISOString(),
    projectId: PROJECT,
    sessionId: id,
    payload: {
      task: id,
      branch: id,
      worktreePath: worktree,
      mode: 'manual',
      model: null,
      effort: null,
    },
  });
}

function openRequest(
  kind: OpenCaseRequest['kind'],
  over: Partial<OpenCaseRequest> & { command?: string } = {},
): OpenCaseRequest {
  const { command = 'git push --force origin main', ...rest } = over;
  const tool = rest.tool ?? 'Bash';
  const input = rest.input ?? { command, description: 'Push branch' };
  const inputHash = hashToolInput(tool, input);
  return {
    v: 1,
    kind,
    sessionId: SESSION,
    via: 'helper',
    toolUseId: kind === 'danger' ? `toolu_${nonce()}` : null,
    tool,
    input,
    inputHash,
    cwd: WORKTREE,
    askerNonce: nonce(),
    commandFull: tool === 'Bash' && rest.input === undefined ? command : null,
    commandRedacted: null,
    description: null,
    ruleIds: [],
    permissionSuggestions: [],
    questions: null,
    deadlineAt: new Date(ms + HOLD_DEADLINE_S * 1000).toISOString(),
    lookupOnly: false,
    ...rest,
  };
}

beforeEach(async () => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
  ms = Date.UTC(2026, 11, 1, 9, 0, 0);
  keys = memoryKeys();
  observedState = 'unknown';
  store.append({
    id: randomUUID(),
    type: 'project.added',
    at: clock().toISOString(),
    projectId: PROJECT,
    payload: { name: 'acme-app', path: 'C:\\work\\acme-app', config: {} },
  });
  addSession(SESSION, WORKTREE);
  addSession(OTHER_SESSION, OTHER_WORKTREE);
  const audit = createAuditWriter({ store, clock: () => clock().toISOString() });
  const pty = createPtyDelivery({
    now: () => ms,
    observed: () => observedState,
    lastKeystroke: () => null,
    observedAt: () => ms,
    livePrompt: () => false,
    write: () => Promise.resolve(),
  });
  const rules = createRuleStore({ store, clock, checkRule: () => Promise.resolve(null) });
  classifyFails = null;
  // Every command holds, but the build an auto-block test allows (it needs its command, A1).
  const classify = (call: { input: unknown }): Promise<Verdict> =>
    classifyFails !== null
      ? Promise.reject(classifyFails)
      : (call.input as { command?: unknown } | null)?.command === SAFE_COMMAND
        ? Promise.resolve({ kind: 'pass' })
        : Promise.resolve({ kind: 'hold', ruleIds: ['git-force-push'] });
  cases = createCaseService({
    store,
    keys,
    clock,
    classify,
    pty,
    rules,
    ready: () => true,
    publish: () => undefined,
    audit,
  });
  polls = [];
  const watched: typeof cases = {
    ...cases,
    poll: (id, q, signal) => {
      const entry = { q, signal, settledAt: null as number | null };
      polls.push(entry);
      return cases.poll(id, q, signal).finally(() => {
        entry.settledAt = Date.now();
      });
    },
    // Late-bound, so a test can spy on the service's hold calls.
    startHold: (id) => cases.startHold(id),
    cancelHold: (id, holdId) => {
      cases.cancelHold(id, holdId);
    },
  };
  api = await startTestApi({
    audit,
    routes: createCaseRoutes({
      cases: watched,
      store,
      keys,
      classify,
      clock,
      audit,
      rulesVersion: '1.0.0',
    }),
  });
});

afterEach(async () => {
  await api.stop();
  store.close();
  temp.remove();
});

const jsonHeaders = { 'content-type': 'application/json' };

describe('case routes', () => {
  it('POST /v1/cases opens a case, rejects cross-session with 403, rejects hash mismatch with 422 + audit, and rejects >1MiB with 413', async () => {
    const req = openRequest('permission', { command: 'npm test' });
    const ok = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(req),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'open', joined: false });

    const cross = await api.hookRequest(OTHER_SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(openRequest('permission', { command: 'npm test' })),
    });
    expect(cross.status).toBe(403);

    const badHash = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        ...openRequest('danger', { command: 'npm test' }),
        inputHash: '0'.repeat(64),
      }),
    });
    expect(badHash.status).toBe(422);
    expect(
      readEvents(store.db)
        .filter((e) => e.type === 'audit.refused')
        .map((e) => e.payload),
    ).toContainEqual({
      route: 'POST /v1/cases',
      presented: 'hook',
      sessionId: SESSION,
      reason: 'The input hash does not match the tool input',
    });

    const huge = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        ...openRequest('permission', { command: 'npm test' }),
        description: 'x'.repeat(1100 * 1024),
      }),
    });
    expect(huge.status).toBe(413);
  });

  it('GET /v1/cases/:id/answer returns pending after waitSeconds, aborts on signal, 404 unknown, and 403 cross-session', async () => {
    const req = openRequest('permission', { command: 'npm test' });
    const openRes = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(req),
    });
    const { caseId } = (await openRes.json()) as { caseId: string };

    const pending = await api.hookRequest(
      SESSION,
      `/v1/cases/${caseId}/answer?nonce=${req.askerNonce}&waitSeconds=0`,
    );
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({ status: 'pending' });

    const cross = await api.hookRequest(
      OTHER_SESSION,
      `/v1/cases/${caseId}/answer?nonce=${req.askerNonce}&waitSeconds=0`,
    );
    expect(cross.status).toBe(403);
    expect(
      readEvents(store.db)
        .filter((e) => e.type === 'audit.refused')
        .map((e) => (e.payload as { route: string }).route),
    ).toContain('GET /v1/cases/:id/answer');

    const missing = await api.hookRequest(
      SESSION,
      `/v1/cases/unknown-id/answer?nonce=${req.askerNonce}&waitSeconds=0`,
    );
    expect(missing.status).toBe(404);

    // Abort while long-polling: the poll gets the request's signal and stops long before 10 s.
    const abort = new AbortController();
    const waitPromise = api.hookRequest(
      SESSION,
      `/v1/cases/${caseId}/answer?nonce=${req.askerNonce}&waitSeconds=10`,
      { signal: abort.signal },
    );
    await vi.waitFor(() => {
      expect(polls.at(-1)?.q.waitSeconds).toBe(10);
    });
    const abortedAt = Date.now();
    abort.abort();
    await expect(waitPromise).rejects.toThrow();
    const poll = polls.at(-1);
    await vi.waitFor(() => {
      expect(poll?.settledAt).not.toBeNull();
    });
    expect(poll?.signal.aborted).toBe(true);
    expect((poll?.settledAt ?? Infinity) - abortedAt).toBeLessThan(2000);
    // Nothing was claimed or delivered for the gone client, and the asker can poll again.
    const types = readEvents(store.db).map((e) => e.type);
    expect(types).not.toContain('case.delivered');
    expect(types).not.toContain('release.used');
    const again = await api.hookRequest(
      SESSION,
      `/v1/cases/${caseId}/answer?nonce=${req.askerNonce}&waitSeconds=0`,
    );
    expect(await again.json()).toEqual({ status: 'pending' });
  });

  it('the answer route reads waitSeconds from the query and answers pending after it', async () => {
    const req = openRequest('permission', { command: 'npm test' });
    const openRes = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(req),
    });
    const { caseId } = (await openRes.json()) as { caseId: string };
    const started = Date.now();
    const res = await api.hookRequest(
      SESSION,
      `/v1/cases/${caseId}/answer?nonce=${req.askerNonce}&waitSeconds=1`,
    );
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(polls.at(-1)?.q.waitSeconds).toBe(1);
  });

  it('POST /v1/cases/:id/decision enforces holdMs on danger and supports allow-always', async () => {
    const dangerReq = openRequest('danger');
    const dangerRes = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(dangerReq),
    });
    const { caseId: dangerId } = (await dangerRes.json()) as { caseId: string };

    const shortHold = await api.request(`/v1/cases/${dangerId}/decision`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ decision: { kind: 'allow' }, holdMs: HOLD_MS - 1 }),
    });
    expect(shortHold.status).toBe(422);
    expect(await shortHold.json()).toEqual({ error: HOLD_MESSAGE, field: 'holdMs' });

    const permReq = openRequest('permission', { command: 'npm test' });
    const permRes = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(permReq),
    });
    const { caseId: permId } = (await permRes.json()) as { caseId: string };

    const always = await api.request(`/v1/cases/${permId}/decision`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        decision: { kind: 'allow-always', rule: 'Bash(npm test)' },
        holdMs: null,
      }),
    });
    expect(always.status).toBe(200);
    expect(await always.json()).toMatchObject({ id: permId, state: 'decided' });

    const answerRes = await api.hookRequest(
      SESSION,
      `/v1/cases/${permId}/answer?nonce=${permReq.askerNonce}&waitSeconds=0`,
    );
    const answerJson = (await answerRes.json()) as { status: string; signed: unknown };
    expect(answerJson.status).toBe('answered');
    expect(
      verifyAnswer(keys.publicKeyPem, answerJson.signed, {
        caseId: permId,
        askerNonce: permReq.askerNonce,
        sessionId: SESSION,
        inputHash: permReq.inputHash,
        cwd: WORKTREE,
        now: clock(),
      }).ok,
    ).toBe(true);
  });

  it('an answers decision with more than 64 keys is 422', async () => {
    const req = openRequest('question', { command: 'npm test' });
    const openRes = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(req),
    });
    const { caseId } = (await openRes.json()) as { caseId: string };
    const answers = Object.fromEntries(
      Array.from({ length: 65 }, (_, i) => [`Question ${String(i)}`, 'yes']),
    );
    const tooMany = await api.request(`/v1/cases/${caseId}/decision`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ decision: { kind: 'answer', answers }, holdMs: null }),
    });
    expect(tooMany.status).toBe(422);
    expect(cases.get(caseId)?.state).toBe('open');
  });

  it('POST /v1/cases/:id/redeliver enforces holdMs 999 -> 422 on danger and hook token -> 403 + audit', async () => {
    const dangerReq = openRequest('danger');
    const openRes = await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(dangerReq),
    });
    const { caseId } = (await openRes.json()) as { caseId: string };

    const hookRedeliver = await api.hookRequest(SESSION, `/v1/cases/${caseId}/redeliver`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ holdMs: HOLD_MS }),
    });
    expect(hookRedeliver.status).toBe(403);
    expect(
      readEvents(store.db)
        .filter((e) => e.type === 'audit.refused')
        .map((e) => (e.payload as { route: string }).route),
    ).toContain('POST /v1/cases/:id/redeliver');

    const badHold = await api.request(`/v1/cases/${caseId}/redeliver`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ holdMs: 999 }),
    });
    expect(badHold.status).toBe(422);
    expect(await badHold.json()).toEqual({ error: HOLD_MESSAGE, field: 'holdMs' });

    // Simulate a dropped PTY delivery (`not-delivered-restart`) and verify 200 redeliver.
    const ab = await cases.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_redeliver',
      // With its command: an auto-block without one cannot be allowed (A1).
      toolName: 'Bash',
      input: { command: SAFE_COMMAND },
      facts: { title: 'Blocked by auto mode', category: 'Build' },
      counted: true,
    });
    await cases.decide(ab?.id ?? '', { decision: { kind: 'allow' }, holdMs: null });
    cases.onSessionResumed(SESSION);
    expect(cases.get(ab?.id ?? '')?.deliveryState).toBe('not-delivered-restart');

    const redelivered = await api.request(`/v1/cases/${ab?.id ?? ''}/redeliver`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ holdMs: null }),
    });
    expect(redelivered.status).toBe(200);
    expect(await redelivered.json()).toMatchObject({ id: ab?.id, deliveryState: 'waiting' });
  });

  it('the hold routes check their input before the service; valid input reaches the 404 stubs (M3 wave 1)', async () => {
    const start = vi.spyOn(cases, 'startHold');
    const cancel = vi.spyOn(cases, 'cancelHold');
    const holdId = 'a'.repeat(32);

    for (const bad of ['a'.repeat(31), 'A'.repeat(32), `${'a'.repeat(32)}0`]) {
      const res = await api.request(`/v1/cases/case-1/hold/${bad}`, { method: 'DELETE' });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ field: 'holdId' });
    }
    expect(cancel).not.toHaveBeenCalled();
    const cancelled = await api.request(`/v1/cases/case-1/hold/${holdId}`, { method: 'DELETE' });
    expect(cancelled.status).toBe(404);
    expect(cancel).toHaveBeenCalledWith('case-1', holdId);

    const withBody = await api.request('/v1/cases/case-1/hold', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ holdMs: HOLD_MS }),
    });
    expect(withBody.status).toBe(422);
    expect(start).not.toHaveBeenCalled();
    for (const body of ['{}', undefined]) {
      const res = await api.request('/v1/cases/case-1/hold', {
        method: 'POST',
        headers: jsonHeaders,
        ...(body === undefined ? {} : { body }),
      });
      expect(res.status).toBe(404);
    }
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('GET /v1/inbox returns InboxView', async () => {
    const req = openRequest('permission', { command: 'npm test' });
    await api.hookRequest(SESSION, '/v1/cases', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(req),
    });
    const res = await api.request('/v1/inbox');
    expect(res.status).toBe(200);
    const body = (await res.json()) as InboxView;
    expect(body.ready).toBe(true);
    expect(body.count).toEqual({ known: true, count: 1 });
    expect(body.needsYou).toHaveLength(1);
  });

  it('a failing classify is 503 with a static reason, audited, and its error text is in no answer or event (S2)', async () => {
    const leaked = 'git push --force https://acme-web.example/repo.git';
    classifyFails = new Error(`detector crashed on ${leaked}`);
    const res = await api.hookRequest(SESSION, '/v1/danger/classify', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        v: 1,
        sessionId: SESSION,
        tool: 'Bash',
        input: { command: 'npm test' },
        cwd: WORKTREE,
        askerNonce: nonce(),
      }),
    });
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain(leaked);
    expect(JSON.parse(text)).toMatchObject({ error: 'The danger check failed' });
    const events = readEvents(store.db);
    expect(JSON.stringify(events)).not.toContain(leaked);
    expect(events.filter((e) => e.type === 'audit.refused').map((e) => e.payload)).toContainEqual({
      route: 'POST /v1/danger/classify',
      presented: 'hook',
      sessionId: SESSION,
      reason: 'The danger check failed',
    });
  });

  it('POST /v1/danger/classify returns a SignedVerdict accepted by verifyVerdict and enforces session/input checks', async () => {
    const askerNonce = nonce();
    const input = { command: 'git push --force origin main' };
    const res = await api.hookRequest(SESSION, '/v1/danger/classify', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        v: 1,
        sessionId: SESSION,
        tool: 'Bash',
        input,
        cwd: WORKTREE,
        askerNonce,
      }),
    });
    expect(res.status).toBe(200);
    const signed: unknown = await res.json();
    const verified = verifyVerdict(keys.publicKeyPem, signed, {
      askerNonce,
      sessionId: SESSION,
      inputHash: hashToolInput('Bash', input),
      cwd: WORKTREE,
      now: clock(),
    });
    expect(verified).toMatchObject({
      ok: true,
      body: { rulesVersion: '1.0.0', verdict: { kind: 'hold', ruleIds: ['git-force-push'] } },
    });

    const cross = await api.hookRequest(OTHER_SESSION, '/v1/danger/classify', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        v: 1,
        sessionId: SESSION,
        tool: 'Bash',
        input,
        cwd: WORKTREE,
        askerNonce,
      }),
    });
    expect(cross.status).toBe(403);

    const badInput = await api.hookRequest(SESSION, '/v1/danger/classify', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        v: 1,
        sessionId: SESSION,
        tool: 'Bash',
        input: { description: 'no command' },
        cwd: WORKTREE,
        askerNonce,
      }),
    });
    expect(badInput.status).toBe(422);
    expect(
      readEvents(store.db)
        .filter((e) => e.type === 'audit.refused')
        .map((e) => (e.payload as { route: string }).route),
    ).toContain('POST /v1/danger/classify');

    const missingSession = await api.hookRequest('image-resize', '/v1/danger/classify', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        v: 1,
        sessionId: 'image-resize',
        tool: 'Bash',
        input,
        cwd: WORKTREE,
        askerNonce,
      }),
    });
    expect(missingSession.status).toBe(404);

    const uiForbidden = await api.request('/v1/danger/classify', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        v: 1,
        sessionId: SESSION,
        tool: 'Bash',
        input,
        cwd: WORKTREE,
        askerNonce,
      }),
    });
    expect(uiForbidden.status).toBe(403);
  });

  it('POST /v1/danger/classify passes sessionId and resolves per-project rulesVersion', async () => {
    const seen: Record<string, unknown>[] = [];
    const detectorApi = await startTestApi({
      routes: createCaseRoutes({
        cases,
        store,
        keys,
        clock,
        audit: () => undefined,
        detector: {
          rulesVersion: (projectId) => `${projectId}-v9`,
          classify: (c) => {
            seen.push({ ...c });
            return Promise.resolve({ kind: 'pass' });
          },
        },
      }),
    });
    try {
      const input = { command: 'npm test' };
      const res = await detectorApi.hookRequest(SESSION, '/v1/danger/classify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          sessionId: SESSION,
          tool: 'Bash',
          input,
          cwd: WORKTREE,
          askerNonce: nonce(),
        }),
      });
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      const askerNonce = (body as { body: { askerNonce: string } }).body.askerNonce;
      const verified = verifyVerdict(keys.publicKeyPem, body, {
        askerNonce,
        sessionId: SESSION,
        inputHash: hashToolInput('Bash', input),
        cwd: WORKTREE,
        now: clock(),
      });
      expect(verified).toMatchObject({ ok: true, body: { rulesVersion: `${PROJECT}-v9` } });
      expect(seen[0]).toMatchObject({ projectId: PROJECT, sessionId: SESSION });
    } finally {
      await detectorApi.stop();
    }
  });

  it('POST /v1/danger/classify signs host only when the request carried one (M3 wave 1)', async () => {
    const input = { command: 'git push --force origin main' };
    const ask = async (host?: string): Promise<unknown> => {
      const res = await api.hookRequest(SESSION, '/v1/danger/classify', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          v: 1,
          sessionId: SESSION,
          tool: 'Bash',
          input,
          cwd: WORKTREE,
          askerNonce: nonce(),
          ...(host === undefined ? {} : { host }),
        }),
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    const expectFor = (signed: unknown) => ({
      askerNonce: (signed as { body: { askerNonce: string } }).body.askerNonce,
      sessionId: SESSION,
      inputHash: hashToolInput('Bash', input),
      cwd: WORKTREE,
      now: clock(),
    });
    const plain = await ask();
    expect(Object.keys((plain as { body: object }).body)).not.toContain('host');
    expect(verifyVerdict(keys.publicKeyPem, plain, expectFor(plain)).ok).toBe(true);
    const screened = await ask('process-run');
    expect((screened as { body: { host?: string } }).body.host).toBe('process-run');
    expect(verifyVerdict(keys.publicKeyPem, screened, expectFor(screened))).toEqual({
      ok: false,
      reason: 'host-mismatch',
    });
    expect(
      verifyVerdict(keys.publicKeyPem, screened, { ...expectFor(screened), host: 'process-run' })
        .ok,
    ).toBe(true);
  });
});
