// HTTP to the local API: node:http to 127.0.0.1 only, never through the global agent (with
// NODE_USE_ENV_PROXY it would send the token to HTTP_PROXY). Every call has a hard deadline;
// `withTimeout` also bounds an injected transport, so a hanging app never holds a hook.
import { request } from 'node:http';

export interface HttpResponse {
  status: number;
  body: string;
}

export type PostFn = (
  url: string,
  token: string,
  body: string,
  timeoutMs: number,
) => Promise<HttpResponse>;

/** `token` null: no Authorization header (the hello check). */
export type GetFn = (url: string, token: string | null, timeoutMs: number) => Promise<HttpResponse>;

/** Bodies above this are cut off; no answer of the app comes close. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

export class TimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor() {
    super('request timed out');
  }
}

/** Rejects with `TimeoutError` when `promise` takes longer than `ms`; clears its timer. */
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        reject(new TimeoutError());
      },
      Math.max(0, ms),
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function send(
  method: 'GET' | 'POST',
  url: string,
  token: string | null,
  body: string | null,
  timeoutMs: number,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (token !== null) headers['authorization'] = `Bearer ${token}`;
    if (body !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(body));
    }
    const req = request(url, { method, headers, timeout: timeoutMs, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => {
      req.destroy(new TimeoutError());
    }, timeoutMs);
    req.on('close', () => {
      clearTimeout(timer);
    });
    req.on('timeout', () => {
      req.destroy(new TimeoutError());
    });
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}

export const httpPost: PostFn = (url, token, body, timeoutMs) =>
  send('POST', url, token, body, timeoutMs);

export const httpGet: GetFn = (url, token, timeoutMs) => send('GET', url, token, null, timeoutMs);
