// A fake ApiClient for renderer tests: records every call, answers from `reply`, and lets a test
// push stream messages with `emit`. A request without a reply stays pending until `reply` runs.
import type { StreamMessage } from '../../shared/api-types';
import {
  ApiRequestError,
  type ApiClient,
  type ConnectionStatus,
  type TerminalSocket,
} from '../api/client';

export interface Call {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body: unknown;
}

export interface FakeApi {
  client: ApiClient;
  calls: Call[];
  /** Delivers a stream message to every subscriber. */
  emit(message: StreamMessage): void;
  /**
   * Sets the answer for a path (kept for later requests) and settles requests already waiting
   * for it. An `ApiRequestError` as the result makes the request fail with it.
   */
  reply(path: string, result: unknown): void;
}

interface Waiting {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
}

export function createFakeApi(): FakeApi {
  const calls: Call[] = [];
  const replies = new Map<string, unknown>();
  const waiting = new Map<string, Waiting[]>();
  const listeners = new Set<(message: StreamMessage) => void>();

  const settle = (entry: Waiting, result: unknown): void => {
    if (result instanceof ApiRequestError) entry.reject(result);
    else entry.resolve(result);
  };

  const request = <T>(method: Call['method'], path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body });
    const answer = new Promise<unknown>((resolve, reject) => {
      const entry: Waiting = { resolve, reject };
      if (replies.has(path)) {
        settle(entry, replies.get(path));
        return;
      }
      waiting.set(path, [...(waiting.get(path) ?? []), entry]);
    });
    return answer as Promise<T>;
  };

  const client: ApiClient = {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
    delete: (path, body) => request('DELETE', path, body),
    subscribe: (onMessage, onConnection) => {
      listeners.add(onMessage);
      const status: ConnectionStatus = 'open';
      onConnection(status);
      return () => {
        listeners.delete(onMessage);
      };
    },
    openTerminal: (): TerminalSocket => ({
      input: () => undefined,
      resize: () => undefined,
      onClose: () => () => undefined,
      close: () => undefined,
    }),
  };

  return {
    client,
    calls,
    emit: (message) => {
      for (const listener of listeners) listener(message);
    },
    reply: (path, result) => {
      replies.set(path, result);
      const entries = waiting.get(path) ?? [];
      waiting.delete(path);
      for (const entry of entries) settle(entry, result);
    },
  };
}
