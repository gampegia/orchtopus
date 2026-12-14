// The one route table of the local API (spec 1.2, 1.6): every route declares who may call it and
// whether it answers before the app is ready. That every served route is listed here is
// checked by Task 4's route test, which wires the router to this table.
// Pure: the guard bundle inlines it, so it imports nothing.

/**
 * `none`: no token (the hello check). `hook`: a per-session hook token (hook helper, guard).
 * `ui`: the renderer's token; every decision needs it.
 */
export type Capability = 'none' | 'hook' | 'ui';

export interface RouteSpec {
  method: 'GET' | 'POST' | 'DELETE';
  /** As the router matches it: `:id` stands for one path segment. */
  path: string;
  capability: Capability;
  /** `503`: refused until startup has imported the spool, rebuilt cases and polled once. */
  beforeReady: 'open' | '503';
}

/** Hook tokens and the UI token alike: 32 random bytes as lowercase hex. */
export const HOOK_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export const ROUTES: readonly RouteSpec[] = [
  // Core.
  { method: 'GET', path: '/v1/hello', capability: 'none', beforeReady: 'open' },
  { method: 'GET', path: '/v1/health', capability: 'ui', beforeReady: 'open' },
  { method: 'GET', path: '/v1/state', capability: 'ui', beforeReady: 'open' },
  { method: 'POST', path: '/v1/token/renew', capability: 'ui', beforeReady: '503' },
  // Hook clients: report events, open their own cases, wait for the answer, ask the detector.
  { method: 'POST', path: '/v1/hooks/events', capability: 'hook', beforeReady: 'open' },
  { method: 'POST', path: '/v1/cases', capability: 'hook', beforeReady: '503' },
  { method: 'GET', path: '/v1/cases/:id/answer', capability: 'hook', beforeReady: 'open' },
  { method: 'POST', path: '/v1/danger/classify', capability: 'hook', beforeReady: '503' },
  // Cases and the inbox. Redeliver body: `{ holdMs: number | null }` (ruling C3).
  { method: 'POST', path: '/v1/cases/:id/decision', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/cases/:id/redeliver', capability: 'ui', beforeReady: '503' },
  { method: 'GET', path: '/v1/inbox', capability: 'ui', beforeReady: 'open' },
  { method: 'POST', path: '/v1/notifications/reset', capability: 'ui', beforeReady: '503' },
  // M3 wave 1: the server-measured hold (A8), and the program and trust of a case (C3c).
  { method: 'POST', path: '/v1/cases/:id/hold', capability: 'ui', beforeReady: '503' },
  {
    method: 'DELETE',
    path: '/v1/cases/:id/hold/:holdId',
    capability: 'ui',
    beforeReady: '503',
  },
  { method: 'GET', path: '/v1/cases/:id/program', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/cases/:id/trust', capability: 'ui', beforeReady: '503' },
  // Projects.
  { method: 'POST', path: '/v1/projects/inspect', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/projects', capability: 'ui', beforeReady: '503' },
  { method: 'DELETE', path: '/v1/projects/:id', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/projects/:id/setup-check', capability: 'ui', beforeReady: '503' },
  // M3 wave 1 (C3c): the detector settings and trusted programs of a project.
  { method: 'GET', path: '/v1/projects/:id/detector', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/projects/:id/detector', capability: 'ui', beforeReady: '503' },
  {
    method: 'DELETE',
    path: '/v1/projects/:id/trusted/:trustId',
    capability: 'ui',
    beforeReady: '503',
  },
  // Sessions.
  { method: 'POST', path: '/v1/sessions', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/sessions/:id/open', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/sessions/:id/stop', capability: 'ui', beforeReady: '503' },
  { method: 'DELETE', path: '/v1/sessions/:id', capability: 'ui', beforeReady: '503' },
  { method: 'POST', path: '/v1/sessions/:id/reveal', capability: 'ui', beforeReady: '503' },
  // Cancels a start that is still running, by the requestId its POST /v1/sessions carried.
  {
    method: 'POST',
    path: '/v1/sessions/starts/:requestId/cancel',
    capability: 'ui',
    beforeReady: '503',
  },
  // Terminals.
  { method: 'POST', path: '/v1/terminals/trust', capability: 'ui', beforeReady: '503' },
  { method: 'DELETE', path: '/v1/terminals/:id', capability: 'ui', beforeReady: '503' },
  // WebSocket streams (an HTTP GET upgrade). The snapshot says whether the app is ready.
  { method: 'GET', path: '/v1/events', capability: 'ui', beforeReady: 'open' },
  { method: 'GET', path: '/v1/terminals/:id', capability: 'ui', beforeReady: 'open' },
];
