// A fake Orchtopus app for hook helper tests: the hook routes (hello, open case, answer poll,
// hook events, classify) over an in-memory transport driven by a fake clock, plus `serve()` for
// a real HTTP server on 127.0.0.1 (timing checks). It signs with real Ed25519 keys through the
// shared signing module, so the helper verifies exactly what it verifies in production.
//
// Test-only: never bundled into the helper.
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { KeyObject } from 'node:crypto';
import { statePaths, hookTokenFile, type StatePaths } from '../../main/data-folder';
import type {
  AnswerPollResponse,
  HelloResponse,
  OpenCaseRequest,
  OpenCaseResponse,
} from '../../shared/api-types';
import { caseKeyString, type ClassifyHost, type Verdict } from '../../shared/cases';
import { hashToolInput } from '../../shared/hash';
import {
  generateDecisionKeys,
  signAnswer,
  signHello,
  signVerdict,
} from '../../shared/decision-signing';
import type { AnswerBody, AnswerOutcome, SignedAnswer } from '../../shared/signed-types';
import { SIGNATURE_TTL_S } from '../../shared/signed-types';
import type { GetFn, HttpResponse, PostFn } from '../transport';

/** A clock the tests move by hand; `sleep` moves it at once. */
export interface FakeClock {
  readonly startMs: number;
  now(): Date;
  nowMs(): number;
  elapsedMs(): number;
  advance(ms: number): void;
  sleep(ms: number): Promise<void>;
}

export function fakeClock(startMs = Date.UTC(2026, 11, 1, 9, 0, 0)): FakeClock {
  let current = startMs;
  return {
    startMs,
    now: () => new Date(current),
    nowMs: () => current,
    elapsedMs: () => current - startMs,
    advance: (ms) => {
      current += Math.max(0, ms);
    },
    sleep: (ms) => {
      current += Math.max(0, ms);
      return Promise.resolve();
    },
  };
}

/** The real clock, for `serve()`: `advance` does nothing and `sleep` waits. */
export function realClock(): FakeClock {
  const startMs = Date.now();
  return {
    startMs,
    now: () => new Date(),
    nowMs: () => Date.now(),
    elapsedMs: () => Date.now() - startMs,
    advance: () => undefined,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  };
}

export interface FakeRequest {
  method: 'GET' | 'POST';
  path: string;
  query: Record<string, string>;
  token: string | null;
  body: unknown;
  /** Clock time in ms since the clock's start when the request arrived. */
  at: number;
}

export interface FakeCase {
  id: string;
  request: OpenCaseRequest;
}

interface Decision {
  atMs: number;
  make: (c: FakeCase) => AnswerPollResponse;
}

export interface FakeAppOptions {
  stateRoot: string;
  sessionId: string;
  clock: FakeClock;
  port?: number;
}

function networkError(code: string): Error {
  return Object.assign(new Error(`fake app: ${code}`), { code });
}

function json(status: number, body: unknown): HttpResponse {
  return { status, body: JSON.stringify(body) };
}

function hexToken(): string {
  return randomBytes(32).toString('hex');
}

export class FakeApp {
  readonly clock: FakeClock;
  readonly sessionId: string;
  readonly paths: StatePaths;
  port: number;
  pid = process.pid;
  token = hexToken();
  readonly requests: FakeRequest[] = [];
  readonly cases = new Map<string, FakeCase>();
  /** Connection refused for every request. */
  down = false;
  /** Every request takes this long; above the caller's timeout it times out. */
  delayMs = 0;
  /** Case-opening routes answer 503 until this clock time (ms since start). */
  notReadyUntilMs = 0;
  /** Hello is signed with a key that is not in decision-key.pub. */
  helloBroken = false;
  /** Replaces the answer to `POST /v1/cases` when it returns a response. */
  onOpen: ((req: OpenCaseRequest, app: FakeApp) => HttpResponse | undefined) | null = null;
  /** The verdict `POST /v1/danger/classify` signs. */
  verdict: Verdict = { kind: 'pass' };
  private keys = generateDecisionKeys();
  private decisions: Decision[] = [];
  private restartAtMs: number | null = null;
  private caseCount = 0;

  constructor(options: FakeAppOptions) {
    this.clock = options.clock;
    this.sessionId = options.sessionId;
    this.paths = statePaths(options.stateRoot);
    this.port = options.port ?? 47_000;
  }

  get publicKeyPem(): string {
    return this.keys.publicKeyPem;
  }

  get privateKey(): KeyObject {
    return this.keys.privateKey;
  }

  /** Writes api.json, decision-key.pub and the session's hook token. */
  writeFiles(overrides: { pid?: number; port?: number } = {}): void {
    mkdirSync(this.paths.binDir, { recursive: true });
    mkdirSync(this.paths.secretDir, { recursive: true });
    writeFileSync(
      this.paths.apiFile,
      JSON.stringify({ port: overrides.port ?? this.port, pid: overrides.pid ?? this.pid }),
    );
    this.writeKey();
    this.writeToken(this.token);
  }

  writeKey(): void {
    mkdirSync(this.paths.binDir, { recursive: true });
    writeFileSync(this.paths.decisionKeyFile, this.keys.publicKeyPem);
  }

  writeToken(token: string): void {
    this.token = token;
    mkdirSync(this.paths.secretDir, { recursive: true });
    writeFileSync(hookTokenFile(this.paths, this.sessionId), `${token}\r\n`);
  }

  /** A new key pair (written to decision-key.pub) and no cases, as after an app restart. */
  restart(): void {
    this.keys = generateDecisionKeys();
    this.cases.clear();
    this.writeKey();
  }

  restartAt(elapsedMs: number): void {
    this.restartAtMs = elapsedMs;
  }

  /** From this clock time on, polls (and rejoining opens) get `make(case)`. */
  decide(make: (c: FakeCase) => AnswerPollResponse, atElapsedMs = 0): void {
    this.decisions.push({ atMs: atElapsedMs, make });
  }

  /** A signed answer for this case; `key` defaults to the current key. */
  signAnswer(
    c: FakeCase,
    outcome: AnswerOutcome,
    hookOutput: unknown,
    overrides: Partial<AnswerBody> = {},
    key: KeyObject = this.keys.privateKey,
  ): SignedAnswer {
    const body: AnswerBody = {
      v: 1,
      caseId: c.id,
      askerNonce: c.request.askerNonce,
      sessionId: c.request.sessionId,
      inputHash: c.request.inputHash,
      cwd: c.request.cwd,
      expiresAt: new Date(this.clock.nowMs() + SIGNATURE_TTL_S * 1000).toISOString(),
      outcome,
      hookOutput,
      ...overrides,
    };
    return signAnswer(key, body);
  }

  /** `decide` with a signed answer. */
  answerWith(
    outcome: AnswerOutcome,
    hookOutput: unknown,
    atElapsedMs = 0,
    overrides: Partial<AnswerBody> = {},
    key?: KeyObject,
  ): void {
    this.decide(
      (c) => ({
        status: 'answered',
        signed: this.signAnswer(c, outcome, hookOutput, overrides, key),
      }),
      atElapsedMs,
    );
  }

  requestsTo(path: string | RegExp): FakeRequest[] {
    return this.requests.filter((r) =>
      typeof path === 'string' ? r.path === path : path.test(r.path),
    );
  }

  /** Token-bearing requests, so a test can check no token left before a verified hello. */
  tokenRequests(): FakeRequest[] {
    return this.requests.filter((r) => r.token !== null);
  }

  readonly get: GetFn = (url, token, timeoutMs) =>
    this.transport('GET', url, token, null, timeoutMs);

  readonly post: PostFn = (url, token, body, timeoutMs) =>
    this.transport('POST', url, token, body, timeoutMs);

  /** A real HTTP server on 127.0.0.1 with the same routes; `port` becomes the bound port. */
  async serve(): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
      void this.serveOne(req, res);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    this.port = address.port;
    return {
      port: address.port,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
          server.closeAllConnections();
        }),
    };
  }

  private async serveOne(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const auth = req.headers.authorization;
    const token = auth?.startsWith('Bearer ') === true ? auth.slice(7) : null;
    const body = chunks.length === 0 ? null : Buffer.concat(chunks).toString('utf8');
    let answer: HttpResponse;
    try {
      answer = this.handle(
        req.method === 'POST' ? 'POST' : 'GET',
        `http://127.0.0.1${req.url ?? '/'}`,
        token,
        body,
        60_000,
      );
    } catch {
      answer = json(500, { error: 'fake app failed' });
    }
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body);
  }

  private transport(
    method: 'GET' | 'POST',
    url: string,
    token: string | null,
    body: string | null,
    timeoutMs: number,
  ): Promise<HttpResponse> {
    try {
      this.maybeRestart();
      if (this.down) throw networkError('ECONNREFUSED');
      if (this.delayMs > timeoutMs) {
        this.clock.advance(timeoutMs);
        throw networkError('ETIMEDOUT');
      }
      this.clock.advance(this.delayMs);
      return Promise.resolve(this.handle(method, url, token, body, timeoutMs));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private maybeRestart(): void {
    if (this.restartAtMs !== null && this.clock.elapsedMs() >= this.restartAtMs) {
      this.restartAtMs = null;
      this.restart();
    }
  }

  private handle(
    method: 'GET' | 'POST',
    url: string,
    token: string | null,
    rawBody: string | null,
    timeoutMs: number,
  ): HttpResponse {
    const parsed = new URL(url);
    let body: unknown = null;
    if (rawBody !== null) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return json(400, { error: 'bad json' });
      }
    }
    const request: FakeRequest = {
      method,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      token,
      body,
      at: this.clock.elapsedMs(),
    };
    this.requests.push(request);
    if (method === 'GET' && request.path === '/v1/hello') return this.hello(request);
    if (token !== this.token) return json(401, { error: 'Unauthorized' });
    if (method === 'POST' && request.path === '/v1/hooks/events') return json(202, {});
    if (method === 'POST' && request.path === '/v1/cases') return this.open(body);
    if (method === 'POST' && request.path === '/v1/danger/classify') return this.classify(body);
    const poll = /^\/v1\/cases\/([^/]+)\/answer$/.exec(request.path);
    if (method === 'GET' && poll !== null) {
      return this.poll(decodeURIComponent(poll[1] ?? ''), request.query, timeoutMs);
    }
    return json(404, { error: 'Not found' });
  }

  private hello(request: FakeRequest): HttpResponse {
    const nonce = request.query['nonce'] ?? '';
    if (!/^[0-9a-f]{32,64}$/.test(nonce)) return json(422, { error: 'bad nonce' });
    const key = this.helloBroken ? generateDecisionKeys().privateKey : this.keys.privateKey;
    const response: HelloResponse = {
      v: 1,
      port: this.port,
      pid: this.pid,
      sig: signHello(key, { nonce, port: this.port, pid: this.pid }),
    };
    return json(200, response);
  }

  private notReady(): boolean {
    return this.clock.elapsedMs() < this.notReadyUntilMs;
  }

  private open(body: unknown): HttpResponse {
    if (this.notReady()) return json(503, { error: 'Not ready' });
    const req = body as OpenCaseRequest;
    const override = this.onOpen?.(req, this);
    if (override !== undefined) return override;
    if (req.lookupOnly) {
      const none: OpenCaseResponse = { status: 'none' };
      return json(200, none);
    }
    const key = caseKeyString({
      sessionId: req.sessionId,
      kind: req.kind,
      toolUseId: req.toolUseId,
      inputHash: req.inputHash,
      cwd: req.cwd,
      askerNonce: req.askerNonce,
    });
    let found = this.cases.get(key);
    const joined = found !== undefined;
    if (found === undefined) {
      this.caseCount += 1;
      found = { id: `case-${String(this.caseCount)}`, request: req };
      this.cases.set(key, found);
    }
    if (joined) {
      // A rejoin of a case that already has a due answer gets it at once (check order step 2).
      const due = this.decisions.find((d) => d.atMs <= this.clock.elapsedMs());
      const made = due?.make(found);
      if (made?.status === 'answered') {
        const answered: OpenCaseResponse = {
          status: 'answered',
          caseId: found.id,
          signed: made.signed,
        };
        return json(200, answered);
      }
    }
    const response: OpenCaseResponse = { status: 'open', caseId: found.id, state: 'open', joined };
    return json(200, response);
  }

  private findCase(caseId: string): FakeCase | undefined {
    for (const c of this.cases.values()) if (c.id === caseId) return c;
    return undefined;
  }

  private poll(caseId: string, query: Record<string, string>, timeoutMs: number): HttpResponse {
    const c = this.findCase(caseId);
    if (c === undefined) return json(404, { error: 'Unknown case' });
    if (query['nonce'] !== c.request.askerNonce) return json(403, { error: 'Not your case' });
    const waitMs = Math.min(Number(query['waitSeconds'] ?? '0') * 1000, timeoutMs);
    const due = this.decisions.find((d) => d.atMs <= this.clock.elapsedMs() + waitMs);
    if (due !== undefined) {
      this.clock.advance(due.atMs - this.clock.elapsedMs());
      return json(200, due.make(c));
    }
    if (this.restartAtMs !== null && this.restartAtMs <= this.clock.elapsedMs() + waitMs) {
      this.clock.advance(this.restartAtMs - this.clock.elapsedMs());
      this.maybeRestart();
      throw networkError('ECONNRESET');
    }
    this.clock.advance(waitMs);
    const pending: AnswerPollResponse = { status: 'pending' };
    return json(200, pending);
  }

  private classify(body: unknown): HttpResponse {
    if (this.notReady()) return json(503, { error: 'Not ready' });
    const req = body as {
      tool: string;
      input: unknown;
      askerNonce: string;
      sessionId: string;
      cwd: string;
      host?: ClassifyHost;
    };
    return json(
      200,
      signVerdict(this.keys.privateKey, {
        v: 1,
        askerNonce: req.askerNonce,
        sessionId: req.sessionId,
        inputHash: hashToolInput(req.tool, req.input),
        cwd: req.cwd,
        rulesVersion: 'test',
        verdict: this.verdict,
        expiresAt: new Date(this.clock.nowMs() + SIGNATURE_TTL_S * 1000).toISOString(),
        // As the app: the verdict names its host only when the request did (M3 wave 1).
        ...(req.host === undefined ? {} : { host: req.host }),
      }),
    );
  }
}
