// The local API: HTTP and WebSocket on 127.0.0.1 only. Host and Origin are checked first (see
// auth.ts); then the route is matched and the token checked against the route's capability in
// ROUTES (spec 1.2): the ui token (memory only), a session's hook token, or none for hello.
// Routes that declare `beforeReady: '503'` answer 503 until the app is ready (spec 1.6). Writes
// api.json for the hook helper once it listens and deletes it on close.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { DataPaths } from '../data-folder';
import type { AppSnapshot, ApiError, StreamMessage } from '../../shared/api-types';
import { ROUTES, type RouteSpec } from '../../shared/capabilities';
import type { AuditSink } from './audit';
import { authorize, bearerToken, checkHttpRequest, checkUpgrade, type AuthPolicy } from './auth';
import { createHelloHandler, type HelloSigner } from './hello';
import type { HookTokens } from './hook-tokens';
import { removePortFile, writePortFile } from './port-file';
import { createRouter, HttpError, type ErrorDetails, type RouteTable } from './router';
import { createStreamHub, type TerminalStreamHandler } from './streams';
import type { UiToken } from './ui-token';

export type { TerminalStreamHandler } from './streams';

export const DEFAULT_API_PORT = 47620;
/** Routes the server itself serves; every other handler comes from `options.routes`. */
export const BUILT_IN_ROUTE_KEYS = ['GET /v1/hello', 'POST /v1/token/renew'] as const;
export const MAX_BODY_BYTES = 1024 * 1024;
const HOST = '127.0.0.1';

export interface ApiServerOptions {
  paths: DataPaths;
  preferredPort: number;
  allowedOrigins: readonly string[];
  routes: RouteTable;
  /** The state sent as the first message of every event stream. */
  snapshot: () => AppSnapshot;
  /** The renderer's token, in memory only. */
  uiToken: UiToken;
  /** False until startup has imported the spool, rebuilt cases and polled once (spec 1.6). */
  ready: () => boolean;
  hookTokens: HookTokens;
  /** Signs the hello answer with the decision key (spec 5.1). */
  helloSigner: HelloSigner;
  /** The app's one audit writer (createAuditWriter): coalesced, never throws. */
  audit: AuditSink;
  onTokenRenewed?: () => void;
  /** Where unexpected route errors go. Never receives the token. */
  log?: (message: string) => void;
}

// Members are function properties, so callers can pass them on (`ctx.attachPublisher(api.publish)`).
export interface ApiServer {
  readonly port: number;
  readonly address: () => AddressInfo;
  readonly token: () => string;
  readonly publish: (message: StreamMessage) => void;
  readonly registerTerminalStream: (handler: TerminalStreamHandler) => void;
  /**
   * The `METHOD /path` keys this server answers: its route table and its streams (the terminal
   * stream once a handler is registered).
   */
  readonly servedRoutes: () => string[];
  /** Deletes api.json, closes every stream and the server. Safe to call twice. */
  readonly close: () => Promise<void>;
}

const STATUS_TEXT: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  421: 'Misdirected Request',
  503: 'Not ready',
};

const SPECS: ReadonlyMap<string, RouteSpec> = new Map(
  ROUTES.map((spec) => [`${spec.method} ${spec.path}`, spec]),
);

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  };
  if (body === undefined) {
    res.writeHead(status, headers).end();
    return;
  }
  const text = JSON.stringify(body);
  res
    .writeHead(status, {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(text)),
    })
    .end(text);
}

function sendError(
  res: ServerResponse,
  status: number,
  extra: Record<string, string> = {},
  message?: string,
  field?: string,
  details: ErrorDetails = {},
): void {
  // `ErrorDetails` cannot hold `error` or `field`.
  const body: ApiError & Record<string, unknown> = {
    ...details,
    error: message ?? STATUS_TEXT[status] ?? 'Error',
  };
  if (field !== undefined) body.field = field;
  send(res, status, body, extra);
}

function isJson(contentType: string | undefined): boolean {
  return (contentType ?? '').split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function hasBody(req: IncomingMessage): boolean {
  const length = req.headers['content-length'];
  return req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

class BodyTooLarge extends Error {}

/** How long a refused upload is still drained after the 413, so the client can read it. */
const BODY_LINGER_MS = 1000;

/**
 * Ends the connection BODY_LINGER_MS after a 413 went out, so a client that keeps sending is not
 * drained forever. Closing at once (Connection: close) would reset the connection while the
 * client still sends, and Windows then drops the 413 the client has not read yet.
 */
function closeAfterLinger(req: IncomingMessage, res: ServerResponse): void {
  res.once('finish', () => {
    const socket = req.socket;
    const timer = setTimeout(() => {
      socket.destroy();
    }, BODY_LINGER_MS);
    timer.unref();
    socket.once('close', () => {
      clearTimeout(timer);
    });
  });
}

/** Reads the body up to MAX_BODY_BYTES; larger bodies reject with BodyTooLarge. */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.off('data', onData);
        // Keep draining while the 413 goes out, so the client can read it instead of a reset.
        req.resume();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      if (size <= MAX_BODY_BYTES) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function rejectUpgrade(socket: Duplex, status: number): void {
  const text = STATUS_TEXT[status] ?? 'Error';
  // Destroy only once the status line is flushed: a destroy right away could drop it, and end
  // alone only half-closes (server sockets allow half-open), so a client that never closes its
  // side would keep the socket, and with it server.close(), waiting forever.
  socket.end(
    `HTTP/1.1 ${String(status)} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    () => {
      socket.destroy();
    },
  );
}

/**
 * True when the preferred port cannot be used and a free one should be taken instead:
 * EADDRINUSE (taken) and EACCES (inside a port range Windows reserves for Hyper-V, WSL or Docker).
 */
export function isPortUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'EADDRINUSE' || code === 'EACCES';
}

function listen(server: ReturnType<typeof createServer>, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

export async function startApiServer(options: ApiServerOptions): Promise<ApiServer> {
  const { paths } = options;
  const log =
    options.log ??
    ((message: string): void => {
      console.warn(message);
    });
  const { uiToken } = options;
  let port = 0;
  const policy: AuthPolicy = {
    get port() {
      return port;
    },
    token: () => uiToken.current(),
    allowedOrigins: options.allowedOrigins,
  };
  const hub = createStreamHub({ snapshot: options.snapshot });
  const tokens = { ui: () => uiToken.current(), hook: options.hookTokens };

  const renew = (): string => {
    const token = uiToken.renew();
    hub.closeStale(token);
    options.onTokenRenewed?.();
    return token;
  };

  const routes: RouteTable = {
    ...options.routes,
    'GET /v1/hello': createHelloHandler({
      port: () => port,
      pid: process.pid,
      sign: options.helloSigner,
    }),
    'POST /v1/token/renew': () => Promise.resolve({ status: 200, body: { token: renew() } }),
  };
  for (const key of Object.keys(routes)) {
    if (!SPECS.has(key)) throw new Error(`route without capability: ${key}`);
  }
  const route = createRouter(routes);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const decision = checkHttpRequest({ method: req.method, headers: req.headers }, policy);
    if (decision.kind === 'reject') {
      req.resume();
      sendError(res, decision.status);
      return;
    }
    if (decision.kind === 'preflight') {
      req.resume();
      send(res, 204, undefined, decision.corsHeaders);
      return;
    }
    const cors = decision.corsHeaders;
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${HOST}`);
    const path = url.pathname;
    const match = route(method, path);
    if (match.kind !== 'found') {
      req.resume();
      sendError(res, match.kind === 'not-found' ? 404 : 405, cors);
      return;
    }
    // Every handler key has a spec: checked when the server starts.
    const spec = SPECS.get(match.key) as RouteSpec;
    const auth = authorize(spec, bearerToken(req.headers), tokens);
    if (auth.kind === 'reject') {
      req.resume();
      if (auth.audit !== null) options.audit(auth.audit);
      // An allowed page must be able to read the 401, so it can fetch the new token and retry.
      sendError(res, auth.status, cors);
      return;
    }
    if (spec.beforeReady === '503' && !options.ready()) {
      req.resume();
      sendError(res, 503, { ...cors, 'Retry-After': '1' });
      return;
    }
    // No prototype, so a name such as `__proto__` stays a plain key.
    const query = Object.create(null) as Record<string, string>;
    for (const [name, value] of url.searchParams) {
      if (!Object.hasOwn(query, name)) query[name] = value;
    }

    let body: unknown;
    if (method === 'POST' || hasBody(req)) {
      if (!isJson(req.headers['content-type'])) {
        req.resume();
        sendError(res, 415, cors);
        return;
      }
      if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
        req.resume();
        sendError(res, 413, cors);
        closeAfterLinger(req, res);
        return;
      }
      let raw: Buffer;
      try {
        raw = await readBody(req);
      } catch (error) {
        if (error instanceof BodyTooLarge) {
          sendError(res, 413, cors);
          closeAfterLinger(req, res);
          return;
        }
        throw error;
      }
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw.toString('utf8')) as unknown;
        } catch {
          sendError(res, 400, cors, 'Invalid JSON');
          return;
        }
      }
    } else {
      req.resume();
    }

    // Aborted when the client goes away before the answer went out (long polls stop waiting).
    const aborter = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) aborter.abort();
    });
    try {
      const result = await match.handler({
        params: match.params,
        body,
        caller: auth.caller,
        query,
        signal: aborter.signal,
      });
      send(res, result.status, result.body, cors);
    } catch (error) {
      if (error instanceof HttpError) {
        sendError(res, error.status, cors, error.message, error.field, error.details);
        return;
      }
      log(
        `API route ${method} ${path} failed: ${error instanceof Error ? error.message : 'error'}`,
      );
      sendError(res, 500, cors, 'Internal error');
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, {}, 'Internal error');
      else res.destroy();
    });
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => undefined);
    const decision = checkUpgrade({ headers: req.headers }, policy);
    if (decision.kind === 'reject') {
      rejectUpgrade(socket, decision.status);
      return;
    }
    let path: string;
    try {
      path = new URL(req.url ?? '/', `http://${HOST}`).pathname;
    } catch {
      rejectUpgrade(socket, 400);
      return;
    }
    if (!hub.accepts(path)) {
      rejectUpgrade(socket, 404);
      return;
    }
    hub.handleUpgrade(req, socket, head, decision.token, path);
  });

  try {
    await listen(server, options.preferredPort);
  } catch (error) {
    if (!isPortUnavailable(error)) throw error;
    await listen(server, 0);
  }
  const address = server.address() as AddressInfo;
  port = address.port;
  await writePortFile(paths.apiFile, {
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  });

  let closing: Promise<void> | null = null;
  let terminalStream = false;
  return {
    port,
    address: () => address,
    token: () => uiToken.current(),
    publish: (message) => {
      hub.publish(message);
    },
    registerTerminalStream: (handler) => {
      terminalStream = true;
      hub.registerTerminalStream(handler);
    },
    servedRoutes: () => [
      ...Object.keys(routes),
      'GET /v1/events',
      ...(terminalStream ? ['GET /v1/terminals/:id'] : []),
    ],
    close: () => {
      closing ??= (async () => {
        try {
          await removePortFile(paths.apiFile);
        } finally {
          // A failed delete (EPERM) must not keep the streams and the server open.
          hub.closeAll();
          await new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
            server.closeAllConnections();
          });
        }
      })();
      return closing;
    },
  };
}
