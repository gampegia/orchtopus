// Core routes: health and the app snapshot. `GET /v1/hello` and `POST /v1/token/renew` live in
// server.ts, which owns the port and the ui token.
import { API_VERSION, type AppSnapshot, type HealthResponse } from '../../../shared/api-types';
import type { RouteTable } from '../router';

export function createCoreRoutes(deps: {
  appVersion: string;
  snapshot: () => AppSnapshot;
  /** The server's ready gate; a snapshot served before it carries `ready: false` (spec 5.1). */
  ready?: () => boolean;
}): RouteTable {
  return {
    'GET /v1/health': () => {
      const body: HealthResponse = { apiVersion: API_VERSION, appVersion: deps.appVersion };
      return Promise.resolve({ status: 200, body });
    },
    'GET /v1/state': () => {
      const snapshot = deps.snapshot();
      const ready = snapshot.ready && (deps.ready?.() ?? true);
      return Promise.resolve({ status: 200, body: { ...snapshot, ready } });
    },
  };
}
