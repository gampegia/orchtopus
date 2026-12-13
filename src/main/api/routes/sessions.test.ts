// Session routes with a stub service: validation answers 422 with the field, valid bodies reach
// the service unchanged.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionView } from '../../../shared/api-types';
import type { SessionService } from '../../sessions/session-service';
import { HttpError } from '../router';
import { startTestApi, type TestApi } from '../testing';
import { createSessionRoutes } from './sessions';

const DIGEST = 'a'.repeat(64);

let api: TestApi | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

function stubService() {
  return {
    start: vi.fn<SessionService['start']>(() =>
      Promise.resolve({ id: 's1', state: 'running' } as SessionView),
    ),
    open: vi.fn<SessionService['open']>(() => Promise.resolve({ terminalId: 't1' })),
    stop: vi.fn<SessionService['stop']>(() => Promise.resolve('stopped')),
    remove: vi.fn<SessionService['remove']>(() => Promise.resolve()),
    reveal: vi.fn<SessionService['reveal']>(() => Promise.resolve()),
    vscodeAvailable: vi.fn<SessionService['vscodeAvailable']>(() => Promise.resolve(false)),
    rewriteSessionFiles: vi.fn<SessionService['rewriteSessionFiles']>(() => Promise.resolve()),
    refreshRules: vi.fn<SessionService['refreshRules']>(() => Promise.resolve()),
    rewriteProject: vi.fn<SessionService['rewriteProject']>(() => Promise.resolve()),
    write: vi.fn<SessionService['write']>(() => Promise.resolve()),
    resumePending: vi.fn<SessionService['resumePending']>(() => Promise.resolve()),
    cancelStart: vi.fn<SessionService['cancelStart']>(() => undefined),
  } satisfies SessionService;
}

async function setup() {
  const service = stubService();
  api = await startTestApi({ routes: createSessionRoutes({ service }) });
  const send = (method: string, path: string, body: unknown) =>
    (api as TestApi).request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { service, send, api };
}

const START = {
  projectId: 'acme-app',
  task: 'upload-fix',
  branch: 'orch/upload-fix',
  base: 'remote',
  prompt: null,
  model: null,
  effort: null,
  mode: 'auto',
  requestId: 'request-0001',
};

describe('session routes', () => {
  it('POST /v1/sessions starts with the parsed input (the service uses its request id)', async () => {
    const { service, send } = await setup();
    const res = await send('POST', '/v1/sessions', START);
    expect(res.status).toBe(201);
    expect(service.start).toHaveBeenCalledWith(START);
  });

  it('POST /v1/sessions answers 422 on the task field for an invalid task name', async () => {
    const { service, send } = await setup();
    const res = await send('POST', '/v1/sessions', { ...START, task: 'Upload Fix' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ field: 'task' });
    expect(service.start).not.toHaveBeenCalled();
  });

  it('POST /v1/sessions/:id/open passes resume: true to the service', async () => {
    const { service, send } = await setup();
    expect((await send('POST', '/v1/sessions/s1/open', { cols: 120, rows: 30 })).status).toBe(200);
    expect(service.open).toHaveBeenLastCalledWith('s1', { cols: 120, rows: 30 }, { resume: false });
    const res = await send('POST', '/v1/sessions/s1/open', { cols: 120, rows: 30, resume: true });
    expect(res.status).toBe(200);
    expect(service.open).toHaveBeenLastCalledWith('s1', { cols: 120, rows: 30 }, { resume: true });
    expect(
      (await send('POST', '/v1/sessions/s1/open', { cols: 1, rows: 1, resume: 'yes' })).status,
    ).toBe(422);
  });

  it('open, stop, remove and reveal validate their bodies', async () => {
    const { service, send } = await setup();
    expect((await send('POST', '/v1/sessions/s1/open', { cols: 0, rows: 30 })).status).toBe(422);
    const opened = await send('POST', '/v1/sessions/s1/open', { cols: 120, rows: 30 });
    expect(await opened.json()).toEqual({ terminalId: 't1' });
    expect((await send('POST', '/v1/sessions/s1/stop', {})).status).toBe(204);
    expect(service.stop).toHaveBeenCalledWith('s1');
    expect((await send('DELETE', '/v1/sessions/s1', {})).status).toBe(422);
    expect((await send('DELETE', '/v1/sessions/s1', { confirm: true })).status).toBe(204);
    expect(service.remove).toHaveBeenCalledWith('s1', true, null);
    expect((await send('POST', '/v1/sessions/s1/reveal', { target: 'finder' })).status).toBe(422);
    expect((await send('POST', '/v1/sessions/s1/reveal', { target: 'vscode' })).status).toBe(204);
  });

  it('DELETE answers the ignored-files 409 with its list and digest', async () => {
    const { service, send } = await setup();
    const details = { kind: 'ignored-files', entries: ['.env'], more: 0, digest: DIGEST };
    service.remove.mockRejectedValueOnce(
      new HttpError(409, 'The worktree holds files Git ignores.', undefined, details),
    );
    const res = await send('DELETE', '/v1/sessions/s1', { confirm: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'The worktree holds files Git ignores.',
      ...details,
    });
  });

  it('error details cannot carry error or field (type check)', () => {
    // @ts-expect-error details never replace the message.
    expect(new HttpError(409, 'x', undefined, { error: 'y' }).message).toBe('x');
    // @ts-expect-error details never replace the field.
    expect(new HttpError(409, 'x', undefined, { field: 'y' }).field).toBeUndefined();
  });

  it('DELETE passes the confirmed digest and answers 204', async () => {
    const { service, send } = await setup();
    const res = await send('DELETE', '/v1/sessions/s1', {
      confirm: true,
      deleteIgnored: { digest: DIGEST },
    });
    expect(res.status).toBe(204);
    expect(service.remove).toHaveBeenCalledWith('s1', true, { digest: DIGEST });
    const bad = await send('DELETE', '/v1/sessions/s1', {
      confirm: true,
      deleteIgnored: { digest: 'x' },
    });
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ field: 'deleteIgnored.digest' });
  });

  it('POST /v1/sessions/starts/:requestId/cancel asks the service and answers 204 at once', async () => {
    const { service, send } = await setup();
    const res = await send('POST', '/v1/sessions/starts/request-0001/cancel', {});
    expect(res.status).toBe(204);
    expect(service.cancelStart).toHaveBeenCalledWith('request-0001');
  });

  it('the cancel route passes 404 and 409 on and checks the id and the body', async () => {
    const { service, send } = await setup();
    service.cancelStart.mockImplementationOnce(() => {
      throw new HttpError(404, 'This start does not exist.');
    });
    expect((await send('POST', '/v1/sessions/starts/request-0002/cancel', {})).status).toBe(404);
    service.cancelStart.mockImplementationOnce(() => {
      throw new HttpError(409, 'Too late to cancel.');
    });
    const late = await send('POST', '/v1/sessions/starts/request-0003/cancel', {});
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: 'Too late to cancel.' });
    expect((await send('POST', '/v1/sessions/starts/x/cancel', {})).status).toBe(422);
    expect(
      (await send('POST', '/v1/sessions/starts/request-0004/cancel', { force: true })).status,
    ).toBe(422);
    expect(service.cancelStart).toHaveBeenCalledTimes(2);
  });

  it('the cancel route needs the ui token', async () => {
    const { service, api } = await setup();
    const path = '/v1/sessions/starts/request-0001/cancel';
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    };
    expect((await fetch(api.url(path), init)).status).toBe(401);
    expect((await api.hookRequest('upload-fix', path, init)).status).toBe(403);
    expect(service.cancelStart).not.toHaveBeenCalled();
  });
});
