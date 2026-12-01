import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { TOKEN_RENEWED_CLOSE_CODE, type HelloResponse } from '../../shared/api-types';
import { ROUTES } from '../../shared/capabilities';
import { verifyHello } from '../../shared/decision-signing';
import { createCoreRoutes } from './routes/core';
import { createHookRoutes } from './routes/hooks';
import { createProjectRoutes } from './routes/projects';
import { createSessionRoutes } from './routes/sessions';
import { createTerminalRoutes } from './routes/terminals';
import { parseBody } from './schemas';
import { BUILT_IN_ROUTE_KEYS, isPortUnavailable } from './server';
import { emptySnapshot, startTestApi, TEST_ORIGIN, type TestApi } from './testing';

let api: TestApi | undefined;
let blocker: Server | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
  const held = blocker;
  blocker = undefined;
  if (held)
    await new Promise<void>((resolve) =>
      held.close(() => {
        resolve();
      }),
    );
});

async function started(options: Parameters<typeof startTestApi>[0] = {}): Promise<TestApi> {
  api = await startTestApi(options);
  return api;
}

/** A raw request with a chosen Host header (fetch does not allow setting Host). */
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('startApiServer', () => {
  it('listens on 127.0.0.1 only', async () => {
    const { server } = await started();
    expect(server.address().address).toBe('127.0.0.1');
  });

  it('falls back to a free port when the preferred one is taken', async () => {
    const held = createServer();
    blocker = held;
    await new Promise<void>((resolve) => held.listen(0, '127.0.0.1', resolve));
    const taken = (held.address() as AddressInfo).port;
    const { server, request } = await started({ preferredPort: taken });
    expect(server.port).not.toBe(taken);
    expect(server.port).toBeGreaterThan(0);
    expect((await request('/v1/health')).status).toBe(200);
  });

  it('takes a free port for a taken or a reserved (EACCES) preferred port only', () => {
    expect(isPortUnavailable(Object.assign(new Error('taken'), { code: 'EADDRINUSE' }))).toBe(true);
    expect(isPortUnavailable(Object.assign(new Error('reserved'), { code: 'EACCES' }))).toBe(true);
    expect(isPortUnavailable(Object.assign(new Error('other'), { code: 'EINVAL' }))).toBe(false);
    expect(isPortUnavailable(null)).toBe(false);
  });

  it('writes api.json with the port and removes it on close', async () => {
    const test = await started();
    const written = JSON.parse(readFileSync(test.paths.apiFile, 'utf8')) as Record<string, unknown>;
    expect(written['port']).toBe(test.server.port);
    expect(written['pid']).toBe(process.pid);
    expect(typeof written['startedAt']).toBe('string');
    expect(Number.isNaN(Date.parse(String(written['startedAt'])))).toBe(false);
    await test.server.close();
    expect(existsSync(test.paths.apiFile)).toBe(false);
  });

  it('closes the server even when api.json cannot be deleted', async () => {
    const test = await started();
    api = undefined;
    // A folder in place of api.json makes the delete fail.
    rmSync(test.paths.apiFile);
    mkdirSync(test.paths.apiFile);
    try {
      await expect(test.server.close()).rejects.toThrow();
      await expect(fetch(test.url('/v1/health'))).rejects.toThrow();
    } finally {
      test.temp.remove();
    }
  });

  it('sends the status line of a refused WebSocket upgrade', async () => {
    const { server } = await started();
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: server.port,
        path: '/v1/events',
        headers: {
          host: `localhost:${String(server.port)}`,
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(421);
  });

  it('closes after a refused upgrade whose client keeps its side open', async () => {
    const test = await started();
    const socket = connect({ host: '127.0.0.1', port: test.server.port, allowHalfOpen: true });
    socket.on('error', () => undefined);
    onTestFinished(() => {
      socket.destroy();
    });
    const response = await new Promise<string>((resolve) => {
      let text = '';
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('latin1');
        if (text.includes('\r\n\r\n')) resolve(text);
      });
      socket.write(
        'GET /v1/events HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${String(test.server.port)}\r\n` +
          'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
    });
    expect(response.startsWith('HTTP/1.1 401 ')).toBe(true);
    // The client never ends its side; the server must still drop the socket and shut down.
    const timeout = new Promise<'timeout'>((resolve) =>
      setTimeout(() => {
        resolve('timeout');
      }, 2000),
    );
    expect(await Promise.race([test.server.close().then(() => 'done' as const), timeout])).toBe(
      'done',
    );
  });

  it('GET /v1/health with the token returns apiVersion 1', async () => {
    const { request } = await started();
    const response = await request('/v1/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ apiVersion: 1, appVersion: '0.0.0-test' });
  });

  it('GET /v1/health without the token is 401', async () => {
    const { url } = await started();
    expect((await fetch(url('/v1/health'))).status).toBe(401);
  });

  it('rejects a foreign Host with 421 before checking the token', async () => {
    const { server } = await started();
    const status = await rawGet(server.port, '/v1/health', {
      host: `localhost:${String(server.port)}`,
      authorization: `Bearer ${server.token()}`,
    });
    expect(status).toBe(421);
  });

  it('GET /v1/state returns the snapshot', async () => {
    const { request } = await started();
    const body = (await (await request('/v1/state')).json()) as Record<string, unknown>;
    expect(body['ready']).toBe(false);
    expect(body['projects']).toEqual([]);
  });

  it('rejects a 2 MiB body with 413', async () => {
    const { request } = await started({
      routes: {
        'POST /v1/projects/inspect': (req) => Promise.resolve({ status: 200, body: req.body }),
      },
    });
    const response = await request('/v1/projects/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: 'x'.repeat(2 * 1024 * 1024) }),
    });
    expect(response.status).toBe(413);
  });

  it('answers a chunked upload over 1 MiB with 413 and closes the connection', async () => {
    const { server } = await started({
      routes: {
        'POST /v1/projects/inspect': (req) => Promise.resolve({ status: 200, body: req.body }),
      },
    });
    const result = await new Promise<{ status: number; closed: boolean }>((resolve, reject) => {
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      let status = 0;
      const req = httpRequest({
        host: '127.0.0.1',
        port: server.port,
        path: '/v1/projects/inspect',
        method: 'POST',
        headers: {
          host: `127.0.0.1:${String(server.port)}`,
          authorization: `Bearer ${server.token()}`,
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
      });
      // Keeps sending until the server ends the connection; a server that drains forever
      // would never end it.
      const pump = setInterval(() => {
        if (!req.destroyed) req.write(chunk);
      }, 1);
      const deadline = setTimeout(() => {
        clearInterval(pump);
        req.destroy();
        resolve({ status, closed: false });
      }, 5000);
      req.on('response', (res) => {
        status = res.statusCode ?? 0;
        res.resume();
      });
      req.on('error', () => undefined);
      req.on('close', () => {
        clearInterval(pump);
        clearTimeout(deadline);
        if (status === 0) reject(new Error('closed before a response'));
        else resolve({ status, closed: true });
      });
    });
    expect(result).toEqual({ status: 413, closed: true });
  });

  it('rejects text/plain with 415', async () => {
    const { request } = await started({
      routes: {
        'POST /v1/projects/inspect': (req) => Promise.resolve({ status: 200, body: req.body }),
      },
    });
    const response = await request('/v1/projects/inspect', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(response.status).toBe(415);
  });

  it('passes params and the parsed body to the route, and answers bad JSON with 400', async () => {
    const { request } = await started({
      routes: {
        'POST /v1/sessions/:id/stop': (req) =>
          Promise.resolve({ status: 200, body: { params: req.params, body: req.body } }),
      },
    });
    const ok = await request('/v1/sessions/upload-fix/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: '{"n":1}',
    });
    expect(await ok.json()).toEqual({ params: { id: 'upload-fix' }, body: { n: 1 } });
    const bad = await request('/v1/sessions/upload-fix/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(bad.status).toBe(400);
  });

  it('answers unknown routes with 404 and a known path with another method with 405', async () => {
    const { request } = await started();
    expect((await request('/v1/nothing')).status).toBe(404);
    expect((await request('/v1/health', { method: 'DELETE' })).status).toBe(405);
  });

  it('turns a validation error into 422 with the field', async () => {
    const schema = z.object({ task: z.string().min(1) });
    const { request } = await started({
      routes: {
        'POST /v1/projects': (req) => {
          const body = parseBody(schema, req.body);
          return Promise.resolve({ status: 200, body });
        },
      },
    });
    const response = await request('/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"task":""}',
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['field']).toBe('task');
    expect(typeof body['error']).toBe('string');
  });

  it('answers a throwing route with 500 and no details', async () => {
    const { request } = await started({
      routes: { 'GET /v1/inbox': () => Promise.reject(new Error('secret detail')) },
    });
    const response = await request('/v1/inbox');
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret detail');
  });

  it('POST /v1/token/renew gives a new ui token and closes streams of the old one', async () => {
    const test = await started();
    const old = test.server.token();
    const socket = new WebSocket(
      `ws://127.0.0.1:${String(test.server.port)}/v1/events`,
      ['orchtopus.v1', `orchtopus.token.${old}`],
      { origin: TEST_ORIGIN },
    );
    socket.on('error', () => undefined);
    onTestFinished(() => {
      socket.terminate();
    });
    await new Promise<void>((resolve) => {
      socket.once('message', () => {
        resolve();
      });
    });
    const closing = new Promise<number>((resolve) => socket.once('close', resolve));
    const response = await test.request('/v1/token/renew', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as { token: string };
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).not.toBe(old);
    expect(test.server.token()).toBe(token);
    expect(await closing).toBe(TOKEN_RENEWED_CLOSE_CODE);
    const withOld = await fetch(test.url('/v1/health'), {
      headers: { authorization: `Bearer ${old}` },
    });
    expect(withOld.status).toBe(401);
    const withNew = await fetch(test.url('/v1/health'), {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(withNew.status).toBe(200);
  });

  it('starts without an api-token file and the ui token is not on disk', async () => {
    const test = await started();
    // A hook token puts a file into the secret folder, so the scan reads a secret file too.
    await test.hookRequest('upload-fix', `/v1/hello?nonce=${'a'.repeat(32)}`);
    expect(existsSync(test.paths.tokenFile)).toBe(false);
    const token = test.server.token();
    const files = [...filesUnder(test.paths.root), ...filesUnder(test.paths.stateRoot)];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(readFileSync(file, 'latin1'), file).not.toContain(token);
  });

  it('startApiServer throws for a handler key without a ROUTES entry, and starts while ROUTES lists routes with no handler yet', async () => {
    await expect(
      startTestApi({ routes: { 'GET /v1/not-listed': () => Promise.resolve({ status: 200 }) } }),
    ).rejects.toThrow('route without capability: GET /v1/not-listed');
    // The default test server has no case routes yet: a listed route without a handler is 404.
    const test = await started();
    const response = await test.request('/v1/cases/case-1/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(404);
  });

  it('every handler key the app registers has a ROUTES entry; exactly four are hook routes', () => {
    const stub = {} as never;
    const table = {
      ...createCoreRoutes({ appVersion: '0.0.0-test', snapshot: emptySnapshot }),
      ...createHookRoutes({ store: stub, audit: stub }),
      ...createProjectRoutes({ service: stub }),
      ...createSessionRoutes({ service: stub }),
      ...createTerminalRoutes({ registry: stub }),
    };
    const listed = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
    for (const key of [...Object.keys(table), ...BUILT_IN_ROUTE_KEYS]) {
      expect(listed.has(key), key).toBe(true);
    }
    const hook = ROUTES.filter((r) => r.capability === 'hook').map((r) => `${r.method} ${r.path}`);
    expect(hook.sort()).toEqual([
      'GET /v1/cases/:id/answer',
      'POST /v1/cases',
      'POST /v1/danger/classify',
      'POST /v1/hooks/events',
    ]);
  });

  it('a mutating ui route answers 503 before ready and works after', async () => {
    const test = await started({
      ready: false,
      routes: { 'POST /v1/projects/inspect': () => Promise.resolve({ status: 200, body: {} }) },
    });
    const post = (): Promise<Response> =>
      test.request('/v1/projects/inspect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    const early = await post();
    expect(early.status).toBe(503);
    expect(early.headers.get('retry-after')).toBe('1');
    expect(await early.json()).toEqual({ error: 'Not ready' });
    test.setReady(true);
    expect((await post()).status).toBe(200);
  });

  it('a beforeReady open route (snapshot, hello, hook events) answers before ready', async () => {
    const test = await started({
      ready: false,
      routes: { 'POST /v1/hooks/events': () => Promise.resolve({ status: 202 }) },
    });
    expect((await test.request('/v1/state')).status).toBe(200);
    expect((await fetch(test.url(`/v1/hello?nonce=${'b'.repeat(32)}`))).status).toBe(200);
    const hook = await test.hookRequest('upload-fix', '/v1/hooks/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(hook.status).toBe(202);
  });

  it('GET /v1/state before ready has ready: false', async () => {
    // One flag, as in the app: the snapshot's ready is the server's ready gate.
    let ready = false;
    const test = await started({ ready: false, snapshot: () => ({ ...emptySnapshot(), ready }) });
    const early = await test.request('/v1/state');
    expect(early.status).toBe(200);
    expect(((await early.json()) as { ready: boolean }).ready).toBe(false);
    ready = true;
    test.setReady(true);
    const after = (await (await test.request('/v1/state')).json()) as { ready: boolean };
    expect(after.ready).toBe(true);
  });

  it('hello returns a signature that verifyHello accepts for the nonce, port and pid', async () => {
    const test = await started();
    const nonce = randomBytes(24).toString('hex');
    const response = await fetch(test.url(`/v1/hello?nonce=${nonce}`));
    expect(response.status).toBe(200);
    const hello = (await response.json()) as HelloResponse;
    expect(hello).toMatchObject({ v: 1, port: test.server.port, pid: process.pid });
    const fields = { nonce, port: test.server.port, pid: process.pid };
    expect(verifyHello(test.publicKeyPem, hello.sig, fields)).toBe(true);
    const other = { ...fields, nonce: 'c'.repeat(48) };
    expect(verifyHello(test.publicKeyPem, hello.sig, other)).toBe(false);
  });

  it('hello rejects a nonce that is not 32 to 64 hex characters', async () => {
    const test = await started();
    const bad = ['', 'a'.repeat(31), 'a'.repeat(65), 'A'.repeat(32), 'g'.repeat(32)];
    expect((await fetch(test.url('/v1/hello'))).status).toBe(422);
    for (const nonce of bad) {
      expect((await fetch(test.url(`/v1/hello?nonce=${nonce}`))).status, nonce).toBe(422);
    }
    expect((await fetch(test.url(`/v1/hello?nonce=${'a'.repeat(64)}`))).status).toBe(200);
    const refused = await fetch(test.url('/v1/hello?nonce=xyz'));
    expect(await refused.json()).toEqual({
      error: 'nonce must be 32 to 64 hex characters',
      field: 'nonce',
    });
  });

  it('a case-opening hook route answers 503 before ready, with a valid hook token', async () => {
    const test = await started({
      ready: false,
      routes: { 'POST /v1/cases': () => Promise.resolve({ status: 201 }) },
    });
    const open = (): Promise<Response> =>
      test.hookRequest('upload-fix', '/v1/cases', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    const early = await open();
    expect(early.status).toBe(503);
    expect(early.headers.get('retry-after')).toBe('1');
    test.setReady(true);
    expect((await open()).status).toBe(201);
  });

  it('the ui token on a hook route is 403 and writes an audit entry', async () => {
    const test = await started({
      routes: { 'POST /v1/hooks/events': () => Promise.resolve({ status: 202 }) },
    });
    const response = await test.request('/v1/hooks/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(403);
    expect(test.audits).toEqual([
      {
        route: 'POST /v1/hooks/events',
        presented: 'ui',
        sessionId: null,
        reason: 'ui token on a hook route',
      },
    ]);
  });

  it('a hook token never opens a stream (upgrade 401)', async () => {
    const test = await started();
    await test.hookRequest('upload-fix', `/v1/hello?nonce=${'a'.repeat(32)}`);
    const hookToken = readFileSync(join(test.paths.secretDir, 'hook-upload-fix'), 'utf8');
    for (const path of ['/v1/events', '/v1/terminals/term-1']) {
      const socket = new WebSocket(
        `ws://127.0.0.1:${String(test.server.port)}${path}`,
        ['orchtopus.v1', `orchtopus.token.${hookToken}`],
        { origin: TEST_ORIGIN },
      );
      socket.on('error', () => undefined);
      onTestFinished(() => {
        socket.terminate();
      });
      const status = await new Promise<number>((resolve, reject) => {
        socket.once('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
        });
        socket.once('open', () => {
          reject(new Error('upgrade was accepted'));
        });
      });
      expect(status, path).toBe(401);
    }
  });

  it('repeated query names keep the first value; __proto__ stays a plain key', async () => {
    const test = await started({
      routes: {
        'GET /v1/inbox': (req) =>
          Promise.resolve({
            status: 200,
            body: {
              after: req.query['after'],
              nullPrototype: Object.getPrototypeOf(req.query) === null,
              ownProto: Object.hasOwn(req.query, '__proto__'),
              polluted: Object.hasOwn(Object.prototype, 'polluted'),
            },
          }),
      },
    });
    const response = await test.request(
      '/v1/inbox?after=first&after=second&__proto__=x&polluted=1',
    );
    expect(await response.json()).toEqual({
      after: 'first',
      nullPrototype: true,
      ownProto: true,
      polluted: false,
    });
  });

  it('a signal stays unaborted after a normal answer', async () => {
    let seen: AbortSignal | null = null;
    const test = await started({
      routes: {
        'GET /v1/inbox': (req) => {
          seen = req.signal;
          return Promise.resolve({ status: 200, body: {} });
        },
      },
    });
    expect((await test.request('/v1/inbox')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((seen as AbortSignal | null)?.aborted).toBe(false);
  });

  it('a hook token on a ui route is 403 and reported to the audit sink once per 60 s', async () => {
    const test = await started();
    expect((await test.hookRequest('upload-fix', '/v1/health')).status).toBe(403);
    expect((await test.hookRequest('upload-fix', '/v1/health')).status).toBe(403);
    expect(test.audits).toEqual([
      {
        route: 'GET /v1/health',
        presented: 'hook',
        sessionId: 'upload-fix',
        reason: 'hook token on a ui route',
      },
    ]);
  });

  it('a handler sees the query string of its request and its caller', async () => {
    const test = await started({
      routes: {
        'GET /v1/inbox': (req) =>
          Promise.resolve({ status: 200, body: { query: req.query, caller: req.caller } }),
      },
    });
    const response = await test.request('/v1/inbox?after=case-1&limit=20');
    expect(await response.json()).toEqual({
      query: { after: 'case-1', limit: '20' },
      caller: { capability: 'ui', sessionId: null },
    });
  });

  it('a long-poll handler sees signal.aborted after the client disconnects', async () => {
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted: (value: boolean) => void = () => undefined;
    const sawAbort = new Promise<boolean>((resolve) => {
      aborted = resolve;
    });
    const callers: unknown[] = [];
    const test = await started({
      routes: {
        'GET /v1/cases/:id/answer': (req) =>
          new Promise((resolve) => {
            callers.push(req.caller);
            req.signal.addEventListener('abort', () => {
              aborted(req.signal.aborted);
              resolve({ status: 204 });
            });
            entered();
          }),
      },
    });
    const client = new AbortController();
    const polling = test
      .hookRequest('upload-fix', '/v1/cases/case-1/answer', { signal: client.signal })
      .then(
        () => 'answered',
        () => 'aborted',
      );
    await inside;
    client.abort();
    expect(await polling).toBe('aborted');
    expect(await sawAbort).toBe(true);
    expect(callers).toEqual([{ capability: 'hook', sessionId: 'upload-fix' }]);
  });
});

/** Every file below `dir`. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}
