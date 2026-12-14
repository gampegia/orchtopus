import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { STREAM_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from '../../shared/api-types';
import type { ApiConnection } from '../../shared/preload-api';
import { ApiRequestError, createApiClient, type ConnectionStatus } from './client';

/** A WebSocket stand-in: tests open, drop and read it by hand. */
class FakeSocket {
  static readonly OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function connectionOf(token: string, port = 4100): ApiConnection {
  return { baseUrl: `http://127.0.0.1:${String(port)}`, token };
}

/** A preload whose `connection()` hands out the given tokens in order, then repeats the last. */
function preloadWith(...tokens: string[]): { connection: Mock<() => Promise<ApiConnection>> } {
  let index = 0;
  return {
    connection: vi.fn<() => Promise<ApiConnection>>(() => {
      const token = tokens[Math.min(index, tokens.length - 1)] ?? 'none';
      index += 1;
      return Promise.resolve(connectionOf(token));
    }),
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  fetchMock.mockReset();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function authorizationOf(call: number): string {
  const init = fetchMock.mock.calls[call]?.[1];
  return (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
}

/** Subscribes, lets the first connection lookup finish and returns the helpers a test needs. */
async function subscribed(preload: ReturnType<typeof preloadWith>) {
  const client = createApiClient(preload);
  const statuses: ConnectionStatus[] = [];
  const stop = client.subscribe(
    () => undefined,
    (status) => {
      statuses.push(status);
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  return { stop, statuses };
}

const sockets = (): number => FakeSocket.instances.length;

describe('event stream reconnect', () => {
  it('reconnect delays are 250, 500, 1000, 2000, 4000, 5000, 5000 ms', async () => {
    await subscribed(preloadWith('token-a'));
    expect(sockets()).toBe(1);
    for (const delay of [250, 500, 1000, 2000, 4000, 5000, 5000]) {
      const before = sockets();
      FakeSocket.instances[before - 1]?.drop();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sockets(), `no reconnect before ${String(delay)} ms`).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets(), `reconnect at ${String(delay)} ms`).toBe(before + 1);
    }
  });

  it('a working open resets the delay to 250 ms', async () => {
    await subscribed(preloadWith('token-a'));
    // Grow the delay to 1000 ms with three failed attempts.
    for (const delay of [250, 500, 1000]) {
      FakeSocket.instances.at(-1)?.drop();
      await vi.advanceTimersByTimeAsync(delay);
    }
    FakeSocket.instances.at(-1)?.open();
    const before = sockets();
    FakeSocket.instances.at(-1)?.drop();
    await vi.advanceTimersByTimeAsync(249);
    expect(sockets()).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets()).toBe(before + 1);
  });

  it('a drop asks the preload again and sends the new token in the subprotocol (4401 is no special case)', async () => {
    const preload = preloadWith('token-old', 'token-new');
    await subscribed(preload);
    expect(FakeSocket.instances[0]?.protocols).toEqual([
      STREAM_PROTOCOL,
      `${TOKEN_PROTOCOL_PREFIX}token-old`,
    ]);
    FakeSocket.instances[0]?.open();
    FakeSocket.instances[0]?.drop(4401);
    await vi.advanceTimersByTimeAsync(250);
    expect(preload.connection).toHaveBeenCalledTimes(2);
    expect(FakeSocket.instances[1]?.protocols).toEqual([
      STREAM_PROTOCOL,
      `${TOKEN_PROTOCOL_PREFIX}token-new`,
    ]);
  });

  it('onConnection reports connecting, open, closed in order', async () => {
    const { statuses } = await subscribed(preloadWith('token-a'));
    FakeSocket.instances[0]?.open();
    FakeSocket.instances[0]?.drop();
    expect(statuses).toEqual(['connecting', 'open', 'closed']);
    await vi.advanceTimersByTimeAsync(250);
    expect(statuses).toEqual(['connecting', 'open', 'closed', 'connecting']);
  });

  it('stopping the subscription cancels the pending retry', async () => {
    const { stop } = await subscribed(preloadWith('token-a'));
    FakeSocket.instances[0]?.drop();
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets()).toBe(1);
  });

  it('a failed connection lookup retries and is not cached', async () => {
    const connection = vi
      .fn<() => Promise<ApiConnection>>()
      .mockRejectedValueOnce(new Error('preload not ready'))
      .mockResolvedValue(connectionOf('token-a'));
    const { statuses } = await subscribed({ connection });
    expect(sockets()).toBe(0);
    expect(statuses).toEqual(['connecting', 'closed']);
    await vi.advanceTimersByTimeAsync(250);
    expect(connection).toHaveBeenCalledTimes(2);
    expect(sockets()).toBe(1);
  });

  it('a failed connection lookup is not cached for requests either', async () => {
    const connection = vi
      .fn<() => Promise<ApiConnection>>()
      .mockRejectedValueOnce(new Error('preload not ready'))
      .mockResolvedValue(connectionOf('token-a'));
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    const client = createApiClient({ connection });
    await expect(client.get('/v1/state')).rejects.toThrow('preload not ready');
    await expect(client.get('/v1/state')).resolves.toEqual({ ok: true });
    expect(connection).toHaveBeenCalledTimes(2);
  });
});

describe('requests', () => {
  it('a 401 fetches the connection once more and retries once with the new token', async () => {
    const preload = preloadWith('token-old', 'token-new');
    fetchMock
      .mockResolvedValueOnce(jsonResponse(401, { error: 'bad token' }))
      .mockResolvedValueOnce(jsonResponse(200, { fine: true }));
    const result = await createApiClient(preload).get('/v1/state');
    expect(result).toEqual({ fine: true });
    expect(preload.connection).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authorizationOf(0)).toBe('Bearer token-old');
    expect(authorizationOf(1)).toBe('Bearer token-new');
  });

  it('a second 401 throws ApiRequestError 401 and sends no third request', async () => {
    const preload = preloadWith('token-old', 'token-new');
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(401, { error: 'Missing or invalid token' })),
    );
    const failure = await createApiClient(preload)
      .get('/v1/state')
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(ApiRequestError);
    expect((failure as ApiRequestError).status).toBe(401);
    expect((failure as ApiRequestError).message).toBe('Missing or invalid token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(preload.connection).toHaveBeenCalledTimes(2);
  });
});
