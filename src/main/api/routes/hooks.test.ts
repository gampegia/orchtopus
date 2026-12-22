import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashToolInput, sha256Hex } from '../../../shared/hash';
import {
  MAX_ASSISTANT_MESSAGE_LENGTH,
  TRUNCATED_MARKER,
  type HookEnvelope,
  type MemoryOnlyFields,
} from '../../../shared/hook-envelope';
import { openStore, readEvents, type Store } from '../../store/event-log';
import { getSession, getSessionState } from '../../store/projections';
import { makeTempDir, type TempDir } from '../../store/testing';
import { coalesceAudit, createAuditWriter, type AuditSink } from '../audit';
import type { RouteTable } from '../router';
import { HttpError } from '../router';
import { routeRequest, startTestApi, type TestApi } from '../testing';
import type { PausedCounter } from '../../sessions/paused-counter';
import type { StallTracker } from '../../sessions/stall-tracker';
import { HEARTBEAT_LOG_EVERY_S } from '../../timings';
import { createHookRoutes, setEnvelopeListener } from './hooks';

const CLAUDE_ID = 'c0ffee00-0000-4000-8000-000000000001';
const WORKTREE = 'C:\\repos\\acme-app\\.claude\\worktrees\\upload-fix';
const CLAUDE_B = 'c0ffee00-0000-4000-8000-000000000002';
const WORKTREE_B = 'C:\\repos\\acme-app\\.claude\\worktrees\\report-export';
const CLEARED = 'c0ffee00-0000-4000-8000-000000000003';

let temp: TempDir;
let store: Store;
let api: TestApi;
/** The one audit writer, shared by the hooks route and the server as in the app. */
let audit: AuditSink;

beforeEach(async () => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
  audit = createAuditWriter({ store, clock });
  api = await startTestApi({ routes: createHookRoutes({ store, audit }), audit });
});

function clock(): string {
  return '2026-11-27T09:00:06.000Z';
}

afterEach(async () => {
  setEnvelopeListener(null);
  await api.stop();
  store.close();
  temp.remove();
});

function envelope(overrides: Partial<HookEnvelope> = {}): HookEnvelope {
  return {
    v: 1,
    id: randomUUID(),
    at: '2026-11-27T09:00:05.000Z',
    mode: 'hook',
    hook: 'Stop',
    sessionId: CLAUDE_ID,
    cwd: WORKTREE,
    fields: { stop_hook_active: false },
    ...overrides,
  };
}

/** Posts with the hook token of `sessionId` (default: session A, `upload-fix`). */
function post(body: unknown, sessionId = 'upload-fix'): Promise<Response> {
  return api.hookRequest(sessionId, '/v1/hooks/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function addSession(id = 'upload-fix', worktree = WORKTREE, claudeId = CLAUDE_ID): void {
  store.append({
    id: randomUUID(),
    type: 'session.created',
    at: '2026-11-27T09:00:00.000Z',
    projectId: 'acme-app',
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
  store.append({
    id: randomUUID(),
    type: 'session.started',
    at: '2026-11-27T09:00:01.000Z',
    projectId: 'acme-app',
    sessionId: id,
    payload: { claudeSessionId: claudeId, shortId: claudeId.slice(0, 8) },
  });
}

function addTwoSessions(): void {
  addSession();
  addSession('report-export', WORKTREE_B, CLAUDE_B);
}

/** Restarts the test API with other routes and the same audit writer. */
async function restartWith(routes: RouteTable): Promise<void> {
  await api.stop();
  api = await startTestApi({ routes, audit });
}

describe('POST /v1/hooks/events', () => {
  it('appends a new envelope with 202 and a known id with 200', async () => {
    addSession();
    const item = envelope();
    expect((await post(item)).status).toBe(202);
    expect((await post(item)).status).toBe(200);
    const events = readEvents(store.db).filter((e) => e.type === 'hook.received');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: item.id, sessionId: 'upload-fix' });
    expect(getSessionState(store.db, 'upload-fix')?.lastStopAt).toBe(item.at);
  });

  it('a PermissionDenied reason with a seeded token in a live body is stored as [redacted] (D1)', async () => {
    addSession();
    const token = `npm_${'Ab3'.repeat(12)}`;
    const reason = `[Credential Leakage] sends ${token} to a host`;
    expect((await post(envelope({ hook: 'PermissionDenied', fields: { reason } }))).status).toBe(
      202,
    );
    const log = JSON.stringify(readEvents(store.db));
    expect(log).toContain('"reason":"[Credential Leakage] sends [redacted] to a host"');
    expect(log).not.toContain('npm_');
  });

  it('calls the envelope listener once per new envelope', async () => {
    const seen: string[] = [];
    setEnvelopeListener((e) => {
      seen.push(e.id);
    });
    const item = envelope();
    await post(item);
    await post(item);
    expect(seen).toEqual([item.id]);
  });

  it('hands the token session to the listener, even when the envelope matches no session', async () => {
    addSession();
    const seen: (string | null)[] = [];
    setEnvelopeListener((_e, _memory, sessionId) => {
      seen.push(sessionId);
    });
    await post(envelope({ sessionId: null, cwd: null }));
    expect(seen).toEqual(['upload-fix']);
  });

  it('answers 202 when the listener throws', async () => {
    setEnvelopeListener(() => {
      throw new Error('listener failed');
    });
    expect((await post(envelope())).status).toBe(202);
  });

  it('answers 422 for a body that is not an envelope', async () => {
    expect((await post({ v: 2 })).status).toBe(422);
    expect((await post(envelope({ id: 'bad id!' }))).status).toBe(422);
    expect(readEvents(store.db)).toHaveLength(0);
  });

  it('answers 422 for a time that is not in canonical ISO form', async () => {
    expect((await post(envelope({ at: '2026-11-27T09:00:05Z' }))).status).toBe(422);
    expect((await post(envelope({ at: '2026-11-27T10:00:05.000+01:00' }))).status).toBe(422);
    expect(readEvents(store.db)).toHaveLength(0);
  });

  it('answers 422 for a time more than 5 minutes ahead and accepts one within', async () => {
    const ahead = (ms: number): string => new Date(Date.now() + ms).toISOString();
    expect((await post(envelope({ at: ahead(6 * 60_000) }))).status).toBe(422);
    expect(readEvents(store.db)).toHaveLength(0);
    expect((await post(envelope({ at: ahead(60_000) }))).status).toBe(202);
  });

  it('logs a clear envelope whose session id is not a UUID, with its length only', async () => {
    await api.stop();
    const lines: string[] = [];
    api = await startTestApi({
      audit,
      routes: createHookRoutes({ store, audit, log: (line) => lines.push(line) }),
    });
    addSession();
    const fields = { source: 'clear' };
    await post(envelope({ hook: 'SessionStart', sessionId: CLAUDE_ID, fields }));
    expect(lines).toEqual([]);
    const odd = envelope({ hook: 'SessionStart', sessionId: 'clr-7', fields });
    expect((await post(odd)).status).toBe(202);
    expect(lines).toEqual([
      'A /clear envelope has a session id that is not a UUID (5 characters); the id is kept.',
    ]);
    expect(lines.join('')).not.toContain('clr-7');
  });

  it('drops fields outside the kept list', async () => {
    const item = { ...envelope(), fields: { tool_name: 'Bash', prompt: 'secret prompt text' } };
    await post(item);
    const stored = JSON.stringify(readEvents(store.db));
    expect(stored).not.toContain('secret prompt text');
  });

  it('hands last_assistant_message to the listener only, capped with the marker', async () => {
    addSession();
    const seen: (string | undefined)[] = [];
    setEnvelopeListener((_e, memory) => {
      seen.push(memory.last_assistant_message);
    });
    const long = `${'A'.repeat(19_990)}TAILSECRET`;
    const short = 'Which file name do you prefer?';
    await post({
      ...envelope(),
      fields: { stop_hook_active: false, last_assistant_message: long },
    });
    await post({ ...envelope(), fields: { last_assistant_message: short } });
    await post(envelope());
    expect(seen[0]).toHaveLength(MAX_ASSISTANT_MESSAGE_LENGTH);
    expect(seen[0]?.endsWith(TRUNCATED_MARKER)).toBe(true);
    expect(seen[0]).not.toContain('TAILSECRET');
    expect(seen.slice(1)).toEqual([short, undefined]);
    const stored = JSON.stringify(readEvents(store.db));
    expect(stored).not.toContain('last_assistant_message');
    expect(stored).not.toContain('AAAAAAAAAA');
    expect(stored).not.toContain(short);
  });

  describe('tool_input (A1)', () => {
    const SEEDED = ['acme', 'seed', 'b7d1e0c94f2a'].join('-');
    const command = `curl -s -H "Authorization: Bearer ${SEEDED}" https://api.acme-collect.invalid/status`;
    const input = { command, description: 'Check the status' };

    function denied(fields: Record<string, unknown>): Record<string, unknown> {
      return { ...envelope({ hook: 'PermissionDenied' }), fields };
    }

    function listen(): (MemoryOnlyFields['tool_input'] | undefined)[] {
      const seen: (MemoryOnlyFields['tool_input'] | undefined)[] = [];
      setEnvelopeListener((_e, memory) => {
        seen.push(memory.tool_input);
      });
      return seen;
    }

    function refusals(): unknown[] {
      return readEvents(store.db)
        .filter((e) => e.type === 'audit.refused')
        .map((e) => e.payload);
    }

    const MISMATCH = {
      route: 'POST /v1/hooks/events',
      presented: 'hook',
      sessionId: 'upload-fix',
      reason: 'tool_input hash mismatch',
    };

    it('a tool_input whose hash matches input_hash reaches the listener', async () => {
      addSession();
      const seen = listen();
      const body = denied({
        tool_name: 'Bash',
        input_hash: hashToolInput('Bash', input),
        tool_input: { tool: 'Bash', input },
      });
      expect((await post(body)).status).toBe(202);
      expect(seen).toEqual([{ tool: 'Bash', input }]);
      expect(refusals()).toEqual([]);
    });

    it('a tool_input whose hash differs from input_hash is dropped with an audit event', async () => {
      addSession();
      const seen = listen();
      const body = denied({
        tool_name: 'Bash',
        input_hash: hashToolInput('Bash', { command: 'npm test' }),
        tool_input: { tool: 'Bash', input },
      });
      expect((await post(body)).status).toBe(202);
      expect(seen).toEqual([undefined]);
      expect(refusals()).toEqual([MISMATCH]);
    });

    it('a tool_input without an input_hash is dropped with an audit event', async () => {
      addSession();
      const seen = listen();
      const noHash = denied({ tool_name: 'Bash', tool_input: { tool: 'Bash', input } });
      expect((await post(noHash)).status).toBe(202);
      expect(seen).toEqual([undefined]);
      expect(refusals()).toEqual([MISMATCH]);
    });

    it('a tool_input hashed under another tool name is dropped with an audit event', async () => {
      addSession();
      const seen = listen();
      const body = denied({
        tool_name: 'Bash',
        input_hash: hashToolInput('PowerShell', input),
        tool_input: { tool: 'PowerShell', input },
      });
      expect((await post(body)).status).toBe(202);
      expect(seen).toEqual([undefined]);
      expect(refusals()).toEqual([MISMATCH]);
    });

    it('a tool_input on a hook other than PermissionDenied is dropped without an audit event', async () => {
      addSession();
      const seen = listen();
      for (const hook of ['PreToolUse', 'PostToolUse', 'Stop']) {
        const body = {
          ...envelope({ hook }),
          fields: {
            tool_name: 'Bash',
            input_hash: hashToolInput('Bash', input),
            tool_input: { tool: 'Bash', input },
          },
        };
        expect((await post(body)).status).toBe(202);
      }
      expect(seen).toEqual([undefined, undefined, undefined]);
      expect(refusals()).toEqual([]);
    });

    it('tool_input never reaches the event log', async () => {
      addSession();
      const seededCommand = command;
      await post(
        denied({
          tool_name: 'Bash',
          input_hash: hashToolInput('Bash', input),
          tool_input: { tool: 'Bash', input },
        }),
      );
      await post(denied({ tool_name: 'Bash', tool_input: { tool: 'Bash', input } }));
      const eventsJson = JSON.stringify(readEvents(store.db));
      expect(eventsJson).not.toContain(seededCommand);
      expect(eventsJson).not.toContain(SEEDED);
      expect(eventsJson).not.toContain('tool_input"');
    });
  });

  it('needs the token', async () => {
    const response = await api.request('/v1/hooks/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify(envelope()),
    });
    expect(response.status).toBe(401);
  });

  it('a hook token of session A posting an envelope that matches session B is 403, writes audit.refused and appends no hook.received for B', async () => {
    addTwoSessions();
    const forged = envelope({ sessionId: CLAUDE_B, cwd: WORKTREE_B });
    const refused = await post(forged);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'The envelope belongs to another session' });
    const events = readEvents(store.db);
    expect(events.filter((e) => e.type === 'hook.received')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'audit.refused').map((e) => e.payload)).toEqual([
      {
        route: 'POST /v1/hooks/events',
        presented: 'hook',
        sessionId: 'upload-fix',
        reason: 'envelope of another session',
      },
    ]);
  });

  it('a hook token calling POST /v1/cases/:id/decision with curl-style headers is 403 with audit.refused', async () => {
    addSession();
    const decided: unknown[] = [];
    await restartWith({
      ...createHookRoutes({ store, audit }),
      'POST /v1/cases/:id/decision': (req) => {
        decided.push(req.body);
        return Promise.resolve({ status: 200 });
      },
    });
    const response = await api.hookRequest('upload-fix', '/v1/cases/case-1/decision', {
      method: 'POST',
      headers: { 'user-agent': 'curl/8.4.0', accept: '*/*', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    expect(response.status).toBe(403);
    expect(decided).toEqual([]);
    const audits = readEvents(store.db).filter((e) => e.type === 'audit.refused');
    expect(audits.map((e) => e.payload)).toEqual([
      {
        route: 'POST /v1/cases/:id/decision',
        presented: 'hook',
        sessionId: 'upload-fix',
        reason: 'hook token on a ui route',
      },
    ]);
  });

  it('an envelope from session A is stored under A', async () => {
    addTwoSessions();
    const matched = envelope();
    // No Claude id and no cwd: nothing matches, the token names the session.
    const unmatched = envelope({ sessionId: null, cwd: null });
    expect((await post(matched)).status).toBe(202);
    expect((await post(unmatched)).status).toBe(202);
    const stored = readEvents(store.db).filter((e) => e.type === 'hook.received');
    expect(stored.map((e) => [e.id, e.sessionId, e.projectId])).toEqual([
      [matched.id, 'upload-fix', 'acme-app'],
      [unmatched.id, 'upload-fix', 'acme-app'],
    ]);
  });

  it('a SessionStart clear envelope with a new Claude id under session A token updates only A id; the same envelope under B token is 403', async () => {
    addTwoSessions();
    const clear = envelope({
      hook: 'SessionStart',
      sessionId: CLEARED,
      cwd: WORKTREE,
      fields: { source: 'clear' },
    });
    expect((await post(clear, 'report-export')).status).toBe(403);
    expect(getSession(store.db, 'upload-fix')?.claudeSessionId).toBe(CLAUDE_ID);
    expect(getSession(store.db, 'report-export')?.claudeSessionId).toBe(CLAUDE_B);
    expect((await post(clear, 'upload-fix')).status).toBe(202);
    expect(getSession(store.db, 'upload-fix')?.claudeSessionId).toBe(CLEARED);
    expect(getSession(store.db, 'report-export')?.claudeSessionId).toBe(CLAUDE_B);
  });

  it('a failing audit write keeps both refusals a 403, and the next call writes the entry', async () => {
    addTwoSessions();
    let fail = true;
    const lines: string[] = [];
    audit = coalesceAudit(
      (entry) => {
        if (fail) throw new Error('disk full');
        createAuditWriter({ store, clock })(entry);
      },
      { log: (line) => lines.push(line) },
    );
    await restartWith({
      ...createHookRoutes({ store, audit }),
      'POST /v1/cases/:id/decision': () => Promise.resolve({ status: 200 }),
    });
    const forged = (): Promise<Response> =>
      post(envelope({ sessionId: CLAUDE_B, cwd: WORKTREE_B }));
    const decide = (): Promise<Response> =>
      api.hookRequest('upload-fix', '/v1/cases/case-1/decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    expect((await forged()).status).toBe(403);
    expect((await decide()).status).toBe(403);
    expect(lines).toEqual(['Audit write failed: disk full', 'Audit write failed: disk full']);
    expect(readEvents(store.db).filter((e) => e.type === 'audit.refused')).toHaveLength(0);
    fail = false;
    expect((await forged()).status).toBe(403);
    expect((await decide()).status).toBe(403);
    const reasons = readEvents(store.db)
      .filter((e) => e.type === 'audit.refused')
      .map((e) => (e.payload as { reason: string }).reason);
    expect(reasons).toEqual(['envelope of another session', 'hook token on a ui route']);
  });

  it('answers 403 "A hook token is needed" to a call without a hook session', async () => {
    const route = createHookRoutes({ store, audit })['POST /v1/hooks/events'];
    if (route === undefined) throw new Error('route missing');
    // A sync throw or a rejection: the server answers both the same way.
    const call = Promise.resolve().then(() => route(routeRequest({ body: envelope() })));
    await expect(call).rejects.toThrow(new HttpError(403, 'A hook token is needed'));
    expect(readEvents(store.db)).toHaveLength(0);
  });

  it('calls signals.onEnvelope once per new envelope in try/catch and stores assistant message only as hash and length', async () => {
    addSession();
    const seen: { id: string; msg?: string; sessionId: string }[] = [];
    await restartWith(
      createHookRoutes({
        store,
        audit,
        signals: {
          onEnvelope: (env, memory, sessionId) => {
            seen.push({ id: env.id, msg: memory.last_assistant_message, sessionId });
            throw new Error('signal error');
          },
        },
      }),
    );
    const msg = 'Which option do you prefer?';
    const item = {
      ...envelope(),
      fields: { stop_hook_active: false, last_assistant_message: msg },
    };
    expect((await post(item)).status).toBe(202);
    expect((await post(item)).status).toBe(200);
    expect(seen).toEqual([{ id: item.id, msg, sessionId: 'upload-fix' }]);
    const stored = readEvents(store.db).find((e) => e.id === item.id);
    expect(stored?.payload).toMatchObject({
      hookEventName: 'Stop',
      data: {
        assistantMessageSha256: sha256Hex(msg),
        assistantMessageLength: msg.length,
      },
    });
    expect(JSON.stringify(stored)).not.toContain('last_assistant_message');
    expect(JSON.stringify(stored)).not.toContain(msg);
  });

  describe('stall tracker and pause counter feeds', () => {
    type StallFeed = Pick<StallTracker, 'onEnvelope'>;
    type PausedFeed = Pick<PausedCounter, 'onAutoBlock' | 'onToolFinished'>;

    const NOW0 = Date.parse('2026-11-27T09:00:06.000Z');

    async function startFeeds(
      stall: StallFeed | undefined,
      paused: PausedFeed | undefined,
      now: () => number = () => NOW0,
    ): Promise<void> {
      addSession();
      await restartWith(
        createHookRoutes({
          store,
          audit,
          now,
          ...(stall ? { stall } : {}),
          ...(paused ? { paused } : {}),
        }),
      );
    }

    function recorder(): {
      stall: StallFeed;
      seen: { sessionId: string; envelope: HookEnvelope }[];
    } {
      const seen: { sessionId: string; envelope: HookEnvelope }[] = [];
      return {
        seen,
        stall: {
          onEnvelope: (sessionId, env) => {
            seen.push({ sessionId, envelope: env });
          },
        },
      };
    }

    function logged(hook: string): number {
      return readEvents(store.db).filter(
        (e) =>
          e.type === 'hook.received' &&
          (e.payload as { hookEventName?: string }).hookEventName === hook,
      ).length;
    }

    it('MessageDisplay reaches the stall tracker every time but the log keeps one per session per HEARTBEAT_LOG_EVERY_S', async () => {
      const rec = recorder();
      let time = NOW0;
      await startFeeds(rec.stall, undefined, () => time);
      const beat = (): HookEnvelope => envelope({ hook: 'MessageDisplay', fields: {} });
      expect((await post(beat())).status).toBe(202);
      time += 5_000;
      expect((await post(beat())).status).toBeLessThan(300);
      time += (HEARTBEAT_LOG_EVERY_S - 6) * 1000;
      expect((await post(beat())).status).toBeLessThan(300);
      expect(logged('MessageDisplay')).toBe(1);
      time += 1_000;
      expect((await post(beat())).status).toBe(202);
      expect(logged('MessageDisplay')).toBe(2);
      expect(rec.seen.map((s) => s.sessionId)).toEqual(Array<string>(4).fill('upload-fix'));
    });

    it('samples MessageDisplay per session, not across sessions', async () => {
      addTwoSessions();
      await restartWith(createHookRoutes({ store, audit, now: () => NOW0 }));
      await post(envelope({ hook: 'MessageDisplay', fields: {} }), 'upload-fix');
      await post(
        envelope({ hook: 'MessageDisplay', fields: {}, sessionId: CLAUDE_B, cwd: WORKTREE_B }),
        'report-export',
      );
      expect(logged('MessageDisplay')).toBe(2);
    });

    it('PreToolUse and PostToolUse envelopes reach the tracker with tool_use_id and timeout', async () => {
      const rec = recorder();
      await startFeeds(rec.stall, undefined);
      await post(
        envelope({
          hook: 'PreToolUse',
          fields: { tool_name: 'Bash', tool_use_id: 'toolu_01', tool_timeout_ms: 300_000 },
        }),
      );
      await post(envelope({ hook: 'PostToolUse', fields: { tool_use_id: 'toolu_01' } }));
      expect(rec.seen.map((s) => [s.sessionId, s.envelope.hook, s.envelope.fields])).toEqual([
        [
          'upload-fix',
          'PreToolUse',
          { tool_name: 'Bash', tool_use_id: 'toolu_01', tool_timeout_ms: 300_000 },
        ],
        ['upload-fix', 'PostToolUse', { tool_use_id: 'toolu_01' }],
      ]);
    });

    it('Stop passes background_running', async () => {
      const rec = recorder();
      await startFeeds(rec.stall, undefined);
      await post(envelope({ hook: 'Stop', fields: { background_running: 2 } }));
      expect(rec.seen[0]?.envelope.fields['background_running']).toBe(2);
    });

    it('does not feed the tracker for a duplicate or a statusline envelope', async () => {
      const rec = recorder();
      await startFeeds(rec.stall, undefined);
      const item = envelope();
      await post(item);
      await post(item);
      await post(envelope({ mode: 'statusline', hook: 'statusline', fields: { contextPct: 12 } }));
      expect(rec.seen.map((s) => s.envelope.id)).toEqual([item.id]);
    });

    it('a PermissionDenied case opening feeds the counter with the category of the reason', async () => {
      const calls: [string, string | null][] = [];
      await startFeeds(undefined, {
        onAutoBlock: (sessionId, category) => calls.push([sessionId, category]),
        onToolFinished: () => {},
      });
      await post(
        envelope({
          hook: 'PermissionDenied',
          fields: { reason: '[Irreversible Local Destruction] Deleting files', tool_name: 'Bash' },
        }),
      );
      await post(envelope({ hook: 'PermissionDenied', fields: { reason: 'no bracket' } }));
      await post(envelope({ hook: 'PermissionDenied', fields: {} }));
      expect(calls).toEqual([
        ['upload-fix', 'Irreversible Local Destruction'],
        ['upload-fix', null],
        ['upload-fix', null],
      ]);
    });

    it('PostToolUse feeds onToolFinished and nothing else does', async () => {
      const finished: string[] = [];
      await startFeeds(undefined, {
        onAutoBlock: () => {},
        onToolFinished: (sessionId) => finished.push(sessionId),
      });
      await post(envelope({ hook: 'PreToolUse', fields: { tool_use_id: 'a' } }));
      await post(envelope({ hook: 'PostToolUse', fields: { tool_use_id: 'a' } }));
      await post(envelope({ hook: 'Stop', fields: {} }));
      expect(finished).toEqual(['upload-fix']);
    });

    it('answers 202, appends, runs every other listener and logs without the content when a feed throws', async () => {
      const logs: string[] = [];
      const signalled: string[] = [];
      addSession();
      setEnvelopeListener(() => {
        throw new Error('listener boom');
      });
      await restartWith(
        createHookRoutes({
          store,
          audit,
          now: () => NOW0,
          log: (m) => logs.push(m),
          signals: { onEnvelope: (env) => signalled.push(env.id) },
          stall: {
            onEnvelope: () => {
              throw new Error('stall boom');
            },
          },
          paused: {
            onAutoBlock: () => {
              throw new Error('paused boom');
            },
            onToolFinished: () => {
              throw new Error('paused boom');
            },
          },
        }),
      );
      const denied = envelope({ hook: 'PermissionDenied', fields: { reason: '[x] y' } });
      const finished = envelope({ hook: 'PostToolUse', fields: {} });
      expect((await post(denied)).status).toBe(202);
      expect((await post(finished)).status).toBe(202);
      expect(readEvents(store.db).map((e) => e.id)).toEqual(
        expect.arrayContaining([denied.id, finished.id]),
      );
      expect(signalled).toEqual([denied.id, finished.id]);
      expect(logs).toEqual([
        'Stall tracker failed: stall boom',
        'Pause counter failed: paused boom',
        'Envelope listener failed: listener boom',
        'Stall tracker failed: stall boom',
        'Pause counter failed: paused boom',
        'Envelope listener failed: listener boom',
      ]);
    });

    it('a statusline envelope never moves the MessageDisplay sample timer', async () => {
      await startFeeds(undefined, undefined);
      await post(envelope({ mode: 'statusline', hook: 'statusline', fields: { contextPct: 3 } }));
      await post(envelope({ hook: 'MessageDisplay', fields: {} }));
      expect(logged('MessageDisplay')).toBe(1);
    });

    it('a SessionEnd envelope drops the sample timer of the session', async () => {
      await startFeeds(undefined, undefined);
      await post(envelope({ hook: 'MessageDisplay', fields: {} }));
      await post(envelope({ hook: 'MessageDisplay', fields: {} }));
      expect(logged('MessageDisplay')).toBe(1);
      await post(envelope({ hook: 'SessionEnd', fields: {} }));
      await post(envelope({ hook: 'MessageDisplay', fields: {} }));
      expect(logged('MessageDisplay')).toBe(2);
    });
  });
});
