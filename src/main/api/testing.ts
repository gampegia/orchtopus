// Test helpers for the local API: a server on a temp data folder and small request helpers.
import { mkdirSync } from 'node:fs';
import { generateDecisionKeys, signHello } from '../../shared/decision-signing';
import type { AppSnapshot } from '../../shared/api-types';
import { initialClientState } from '../../shared/client-state';
import type { AuditEntry } from '../../shared/events';
import { resolveDataPaths, type DataPaths } from '../data-folder';
import { makeTempDir, type TempDir } from '../store/testing';
import { coalesceAudit, type AuditSink } from './audit';
import { createHookTokens, type HookTokens } from './hook-tokens';
import { createCoreRoutes } from './routes/core';
import type { Caller, RouteRequest, RouteTable } from './router';
import { startApiServer, type ApiServer } from './server';
import { createUiToken } from './ui-token';

export const TEST_ORIGIN = 'app://orchtopus';

export const emptySnapshot: () => AppSnapshot = initialClientState;

export const UI_CALLER: Caller = { capability: 'ui', sessionId: null };

export function hookCaller(sessionId: string): Caller {
  return { capability: 'hook', sessionId };
}

/** A request for calling a handler directly: the ui caller, no query, a signal never aborted. */
export function routeRequest(init: Partial<RouteRequest> = {}): RouteRequest {
  return {
    params: {},
    body: undefined,
    caller: UI_CALLER,
    query: {},
    signal: new AbortController().signal,
    ...init,
  };
}

export interface TestApi {
  temp: TempDir;
  paths: DataPaths;
  server: ApiServer;
  hookTokens: HookTokens;
  /** Every audit entry the server passed on (to `options.audit`, or to the default writer). */
  audits: AuditEntry[];
  /** The public key that verifies the hello signatures of this server. */
  publicKeyPem: string;
  setReady: (ready: boolean) => void;
  url: (path: string) => string;
  /** fetch with Host and the current ui bearer token set. */
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** fetch with the hook token of `sessionId` (issued on first use). */
  hookRequest: (sessionId: string, path: string, init?: RequestInit) => Promise<Response>;
  stop: () => Promise<void>;
}

export async function startTestApi(
  options: {
    preferredPort?: number;
    routes?: RouteTable;
    snapshot?: () => AppSnapshot;
    /** Default true, so mutating routes answer at once. */
    ready?: boolean;
    /**
     * The app's one audit writer, shared with routes such as the hooks route; it is passed to
     * the server as it is. Default: a coalescing writer into `audits`.
     */
    audit?: AuditSink;
  } = {},
): Promise<TestApi> {
  const temp = makeTempDir();
  const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
  mkdirSync(paths.secretDir, { recursive: true });
  const snapshot = options.snapshot ?? emptySnapshot;
  let ready = options.ready ?? true;
  const keys = generateDecisionKeys();
  const hookTokens = createHookTokens({ paths });
  const audits: AuditEntry[] = [];
  let server: ApiServer;
  try {
    server = await startApiServer({
      paths,
      preferredPort: options.preferredPort ?? 0,
      allowedOrigins: [TEST_ORIGIN],
      routes: {
        ...createCoreRoutes({ appVersion: '0.0.0-test', snapshot, ready: () => ready }),
        ...options.routes,
      },
      snapshot,
      uiToken: createUiToken(),
      ready: () => ready,
      hookTokens,
      helloSigner: (fields) => signHello(keys.privateKey, fields),
      audit:
        options.audit === undefined
          ? coalesceAudit((entry) => audits.push(entry))
          : (entry) => {
              audits.push(entry);
              options.audit?.(entry);
            },
    });
  } catch (error) {
    temp.remove();
    throw error;
  }
  const url = (path: string): string => `http://127.0.0.1:${String(server.port)}${path}`;
  const issued = new Map<string, string>();
  const withToken = (path: string, token: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
    return fetch(url(path), { ...init, headers });
  };
  return {
    temp,
    paths,
    server,
    hookTokens,
    audits,
    publicKeyPem: keys.publicKeyPem,
    setReady: (value) => {
      ready = value;
    },
    url,
    request: (path, init = {}) => withToken(path, server.token(), init),
    hookRequest: async (sessionId, path, init = {}) => {
      let token = issued.get(sessionId);
      if (token === undefined) {
        token = await hookTokens.issue(sessionId);
        issued.set(sessionId, token);
      }
      return withToken(path, token, init);
    },
    stop: async () => {
      await server.close();
      temp.remove();
    },
  };
}
