// Core routes: health and the app snapshot. `GET /v1/hello` and `POST /v1/token/renew` live in
// server.ts, which owns the port and the ui token. The snapshot carries the app's ready flag, the
// same one the server's ready gate reads, so a snapshot served before ready says `ready: false`.
import { API_VERSION, type AppSnapshot, type HealthResponse } from '../../../shared/api-types';
import type { RouteTable } from '../router';

export function createCoreRoutes(deps: {
  appVersion: string;
  snapshot: () => AppSnapshot;
}): RouteTable {
  return {
    'GET /v1/health': () => {
      const body: HealthResponse = { apiVersion: API_VERSION, appVersion: deps.appVersion };
      return Promise.resolve({ status: 200, body });
    },
    'GET /v1/state': () => Promise.resolve({ status: 200, body: deps.snapshot() }),
  };
}
