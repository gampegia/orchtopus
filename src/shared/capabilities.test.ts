import { describe, expect, it } from 'vitest';
import { TOKEN_PATTERN } from '../main/api/auth';
import { HOOK_TOKEN_PATTERN, ROUTES, type RouteSpec } from './capabilities';

function find(method: RouteSpec['method'], path: string): RouteSpec | undefined {
  return ROUTES.find((route) => route.method === method && route.path === path);
}

describe('ROUTES', () => {
  it('no duplicate method and path', () => {
    const keys = ROUTES.map((route) => `${route.method} ${route.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('every route declares capability and beforeReady', () => {
    for (const route of ROUTES) {
      expect(['none', 'hook', 'ui']).toContain(route.capability);
      expect(['open', '503']).toContain(route.beforeReady);
      expect(['GET', 'POST', 'DELETE']).toContain(route.method);
      expect(route.path).toMatch(/^\/v1\//);
    }
  });

  it('contains every M1 route', () => {
    const m1: [RouteSpec['method'], string][] = [
      ['GET', '/v1/health'],
      ['GET', '/v1/state'],
      ['POST', '/v1/token/renew'],
      ['POST', '/v1/hooks/events'],
      ['POST', '/v1/projects/inspect'],
      ['POST', '/v1/projects'],
      ['DELETE', '/v1/projects/:id'],
      ['POST', '/v1/projects/:id/setup-check'],
      ['POST', '/v1/sessions'],
      ['POST', '/v1/sessions/:id/open'],
      ['POST', '/v1/sessions/:id/stop'],
      ['DELETE', '/v1/sessions/:id'],
      ['POST', '/v1/sessions/:id/reveal'],
      ['POST', '/v1/terminals/trust'],
      ['DELETE', '/v1/terminals/:id'],
      ['GET', '/v1/events'],
      ['GET', '/v1/terminals/:id'],
    ];
    for (const [method, path] of m1) expect(find(method, path), `${method} ${path}`).toBeDefined();
    expect(find('POST', '/v1/hooks/events')?.capability).toBe('hook');
    for (const [method, path] of m1.filter(([, path]) => path.startsWith('/v1/terminals'))) {
      expect(find(method, path)?.capability).toBe('ui');
    }
    // Nine routes are new (eight M2 routes and the start cancel); `POST /v1/hooks/events` is an
    // M1 route that the list below repeats. Seven more are the M3 wave-1 routes.
    expect(ROUTES).toHaveLength(m1.length + 9 + 7);
  });

  it('the seven wave-1 routes are ui and 503 before ready', () => {
    const wave1: [RouteSpec['method'], string][] = [
      ['POST', '/v1/cases/:id/hold'],
      ['DELETE', '/v1/cases/:id/hold/:holdId'],
      ['GET', '/v1/cases/:id/program'],
      ['POST', '/v1/cases/:id/trust'],
      ['GET', '/v1/projects/:id/detector'],
      ['POST', '/v1/projects/:id/detector'],
      ['DELETE', '/v1/projects/:id/trusted/:trustId'],
    ];
    for (const [method, path] of wave1) {
      expect(find(method, path), `${method} ${path}`).toEqual({
        method,
        path,
        capability: 'ui',
        beforeReady: '503',
      });
    }
  });

  it('cancelling a start takes the ui token and waits for ready', () => {
    expect(find('POST', '/v1/sessions/starts/:requestId/cancel')).toEqual({
      method: 'POST',
      path: '/v1/sessions/starts/:requestId/cancel',
      capability: 'ui',
      beforeReady: '503',
    });
  });

  it('the nine new routes have the capability and beforeReady listed above', () => {
    const added: RouteSpec[] = [
      { method: 'GET', path: '/v1/hello', capability: 'none', beforeReady: 'open' },
      { method: 'POST', path: '/v1/hooks/events', capability: 'hook', beforeReady: 'open' },
      { method: 'POST', path: '/v1/cases', capability: 'hook', beforeReady: '503' },
      { method: 'GET', path: '/v1/cases/:id/answer', capability: 'hook', beforeReady: 'open' },
      { method: 'POST', path: '/v1/danger/classify', capability: 'hook', beforeReady: '503' },
      { method: 'POST', path: '/v1/cases/:id/decision', capability: 'ui', beforeReady: '503' },
      { method: 'POST', path: '/v1/cases/:id/redeliver', capability: 'ui', beforeReady: '503' },
      { method: 'GET', path: '/v1/inbox', capability: 'ui', beforeReady: 'open' },
      { method: 'POST', path: '/v1/notifications/reset', capability: 'ui', beforeReady: '503' },
    ];
    for (const route of added) expect(find(route.method, route.path)).toEqual(route);
  });

  it('every ui route that mutates is 503 before ready', () => {
    for (const route of ROUTES.filter((r) => r.capability === 'ui' && r.method !== 'GET')) {
      expect(route.beforeReady, `${route.method} ${route.path}`).toBe('503');
    }
  });

  it('exactly four routes take a hook token (pinned)', () => {
    const hook = ROUTES.filter((route) => route.capability === 'hook').map(
      (route) => `${route.method} ${route.path}`,
    );
    expect(hook.sort()).toEqual([
      'GET /v1/cases/:id/answer',
      'POST /v1/cases',
      'POST /v1/danger/classify',
      'POST /v1/hooks/events',
    ]);
  });

  it('only the hello route needs no token', () => {
    expect(ROUTES.filter((route) => route.capability === 'none').map((r) => r.path)).toEqual([
      '/v1/hello',
    ]);
  });
});

describe('HOOK_TOKEN_PATTERN', () => {
  it('is 64 lowercase hex characters and is the one token pattern', () => {
    expect(HOOK_TOKEN_PATTERN.test('a'.repeat(64))).toBe(true);
    expect(HOOK_TOKEN_PATTERN.test('A'.repeat(64))).toBe(false);
    expect(HOOK_TOKEN_PATTERN.test('a'.repeat(63))).toBe(false);
    expect(HOOK_TOKEN_PATTERN.test(`${'a'.repeat(64)}\n`)).toBe(false);
    expect(TOKEN_PATTERN).toBe(HOOK_TOKEN_PATTERN);
  });
});
