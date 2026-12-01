import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_ASSISTANT_MESSAGE_LENGTH,
  TRUNCATED_MARKER,
  type HookEnvelope,
} from '../../../shared/hook-envelope';
import { openStore, readEvents, type Store } from '../../store/event-log';
import { getSessionState } from '../../store/projections';
import { makeTempDir, type TempDir } from '../../store/testing';
import { startTestApi, type TestApi } from '../testing';
import { createHookRoutes, setEnvelopeListener } from './hooks';

const CLAUDE_ID = 'c0ffee00-0000-4000-8000-000000000001';
const WORKTREE = 'C:\\repos\\acme-app\\.claude\\worktrees\\upload-fix';

let temp: TempDir;
let store: Store;
let api: TestApi;

beforeEach(async () => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
  api = await startTestApi({ routes: createHookRoutes({ store }) });
});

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

function post(body: unknown): Promise<Response> {
  return api.request('/v1/hooks/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function addSession(): void {
  store.append({
    id: randomUUID(),
    type: 'session.created',
    at: '2026-11-27T09:00:00.000Z',
    projectId: 'acme-app',
    sessionId: 'upload-fix',
    payload: {
      task: 'upload-fix',
      branch: 'upload-fix',
      worktreePath: WORKTREE,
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
    sessionId: 'upload-fix',
    payload: { claudeSessionId: CLAUDE_ID, shortId: 'c0ffee00' },
  });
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
      routes: createHookRoutes({ store, log: (line) => lines.push(line) }),
    });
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

  it('needs the token', async () => {
    const response = await api.request('/v1/hooks/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify(envelope()),
    });
    expect(response.status).toBe(401);
  });
});
