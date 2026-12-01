import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ROUTES, type RouteSpec } from '../../shared/capabilities';
import { resolveDataPaths } from '../data-folder';
import { makeTempDir, type TempDir } from '../store/testing';
import { authorize, checkHttpRequest, checkUpgrade, type AuthPolicy } from './auth';
import { createHookTokens, type HookTokens } from './hook-tokens';

// Token-shaped values are made at run time, never written into the source.
const TOKEN = randomBytes(32).toString('hex');
const OTHER = randomBytes(32).toString('hex');
const policy: AuthPolicy = {
  port: 47620,
  token: () => TOKEN,
  allowedOrigins: ['app://orchtopus'],
};

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { host: '127.0.0.1:47620', ...extra };
}

function spec(method: RouteSpec['method'], path: string): RouteSpec {
  const found = ROUTES.find((r) => r.method === method && r.path === path);
  if (found === undefined) throw new Error(`no route ${method} ${path}`);
  return found;
}

describe('checkHttpRequest', () => {
  it('rejects a foreign Host', () => {
    for (const host of ['localhost:47620', 'evil.test', '127.0.0.1:1', '127.0.0.1']) {
      expect(checkHttpRequest({ method: 'GET', headers: headers({ host }) }, policy)).toEqual({
        kind: 'reject',
        status: 421,
      });
    }
    expect(checkHttpRequest({ method: 'GET', headers: { authorization: 'x' } }, policy)).toEqual({
      kind: 'reject',
      status: 421,
    });
  });

  it('accepts no Origin and the app origin', () => {
    expect(checkHttpRequest({ method: 'GET', headers: headers() }, policy)).toEqual({
      kind: 'ok',
      corsHeaders: {},
    });
    expect(
      checkHttpRequest({ method: 'GET', headers: headers({ origin: 'app://orchtopus' }) }, policy),
    ).toEqual({
      kind: 'ok',
      corsHeaders: { 'Access-Control-Allow-Origin': 'app://orchtopus', Vary: 'Origin' },
    });
  });

  it('rejects https://evil.test with 403', () => {
    for (const origin of ['https://evil.test', 'null', 'app://orchtopus.evil.test']) {
      expect(checkHttpRequest({ method: 'GET', headers: headers({ origin }) }, policy)).toEqual({
        kind: 'reject',
        status: 403,
      });
    }
  });

  it('answers CORS preflight only for allowed origins', () => {
    const preflight = { host: '127.0.0.1:47620', 'access-control-request-method': 'POST' };
    expect(
      checkHttpRequest(
        { method: 'OPTIONS', headers: { ...preflight, origin: 'app://orchtopus' } },
        policy,
      ),
    ).toEqual({
      kind: 'preflight',
      corsHeaders: {
        'Access-Control-Allow-Origin': 'app://orchtopus',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      },
    });
    expect(
      checkHttpRequest(
        { method: 'OPTIONS', headers: { ...preflight, origin: 'https://evil.test' } },
        policy,
      ),
    ).toEqual({ kind: 'reject', status: 403 });
    expect(checkHttpRequest({ method: 'OPTIONS', headers: preflight }, policy)).toEqual({
      kind: 'reject',
      status: 405,
    });
  });
});

describe('authorize', () => {
  let temp: TempDir;
  let hook: HookTokens;
  let hookA: string;
  const tokens = (): { ui: () => string; hook: HookTokens } => ({ ui: () => TOKEN, hook });

  beforeEach(async () => {
    temp = makeTempDir();
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
    mkdirSync(paths.secretDir, { recursive: true });
    hook = createHookTokens({ paths });
    hookA = await hook.issue('upload-fix');
  });

  afterEach(() => {
    temp.remove();
  });

  it('a ui route accepts only the ui token', () => {
    const health = spec('GET', '/v1/health');
    expect(authorize(health, TOKEN, tokens())).toEqual({
      kind: 'ok',
      caller: { capability: 'ui', sessionId: null },
    });
    expect(authorize(health, OTHER, tokens()).kind).toBe('reject');
  });

  it('a hook token on a ui route is 403 with an audit entry naming the session and the route', () => {
    expect(authorize(spec('POST', '/v1/cases/:id/decision'), hookA, tokens())).toEqual({
      kind: 'reject',
      status: 403,
      audit: {
        route: 'POST /v1/cases/:id/decision',
        presented: 'hook',
        sessionId: 'upload-fix',
        reason: 'hook token on a ui route',
      },
    });
  });

  it('the ui token on a hook route is 403', () => {
    const result = authorize(spec('POST', '/v1/hooks/events'), TOKEN, tokens());
    expect(result).toEqual({
      kind: 'reject',
      status: 403,
      audit: {
        route: 'POST /v1/hooks/events',
        presented: 'ui',
        sessionId: null,
        reason: 'ui token on a hook route',
      },
    });
  });

  it('a hook route accepts the hook token and names its session', () => {
    expect(authorize(spec('POST', '/v1/hooks/events'), hookA, tokens())).toEqual({
      kind: 'ok',
      caller: { capability: 'hook', sessionId: 'upload-fix' },
    });
  });

  it('a missing or unknown token is 401', () => {
    for (const route of [spec('GET', '/v1/health'), spec('POST', '/v1/hooks/events')]) {
      for (const bearer of [null, OTHER, 'wrong']) {
        expect(authorize(route, bearer, tokens())).toEqual({
          kind: 'reject',
          status: 401,
          audit: null,
        });
      }
    }
  });

  it('a none route needs no token', () => {
    expect(authorize(spec('GET', '/v1/hello'), null, tokens())).toEqual({
      kind: 'ok',
      caller: { capability: 'none', sessionId: null },
    });
  });

  it('a hook token never opens /v1/events or /v1/terminals/<id> (upgrade 401)', () => {
    for (const path of ['/v1/events', '/v1/terminals/term-1']) {
      const request = {
        url: path,
        headers: {
          host: '127.0.0.1:47620',
          'sec-websocket-protocol': `orchtopus.v1, orchtopus.token.${hookA}`,
        },
      };
      expect(checkUpgrade(request, policy), path).toEqual({ kind: 'reject', status: 401 });
    }
  });
});

describe('checkUpgrade', () => {
  const ws = (extra: Record<string, string> = {}): Record<string, string> => ({
    host: '127.0.0.1:47620',
    'sec-websocket-protocol': `orchtopus.v1, orchtopus.token.${TOKEN}`,
    ...extra,
  });

  it('accepts the token subprotocol and returns the token used', () => {
    expect(checkUpgrade({ headers: ws({ origin: 'app://orchtopus' }) }, policy)).toEqual({
      kind: 'ok',
      token: TOKEN,
    });
  });

  it('rejects a foreign Host, a foreign Origin and a missing or wrong token', () => {
    expect(checkUpgrade({ headers: ws({ host: 'localhost:47620' }) }, policy)).toEqual({
      kind: 'reject',
      status: 421,
    });
    expect(checkUpgrade({ headers: ws({ origin: 'https://evil.test' }) }, policy)).toEqual({
      kind: 'reject',
      status: 403,
    });
    for (const protocols of [
      'orchtopus.v1',
      `orchtopus.token.${TOKEN}`,
      `orchtopus.v1, orchtopus.token.${OTHER}`,
    ]) {
      expect(
        checkUpgrade({ headers: ws({ 'sec-websocket-protocol': protocols }) }, policy),
      ).toEqual({ kind: 'reject', status: 401 });
    }
  });
});
