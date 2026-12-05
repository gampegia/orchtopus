// Request checks of the local API, in this order: Host (421), Origin (403), CORS preflight; then,
// once the route is known, its capability (spec 1.2): no token, the ui token or a session's hook
// token (401 or 403). Tokens are compared in constant time and never logged.
import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { STREAM_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from '../../shared/api-types';
import { HOOK_TOKEN_PATTERN, type RouteSpec } from '../../shared/capabilities';
import type { AuditEntry } from '../../shared/events';
import type { HookTokens } from './hook-tokens';
import type { Caller } from './router';

export interface AuthPolicy {
  port: number;
  /** The current ui token (it changes on renew). Streams take only this token. */
  token: () => string;
  /** Browser origins allowed to call the API. Requests without an Origin are allowed too. */
  allowedOrigins: readonly string[];
}

type Headers = IncomingHttpHeaders | Readonly<Record<string, string | undefined>>;

export type HttpDecision =
  | { kind: 'reject'; status: 403 | 405 | 421 }
  | { kind: 'preflight'; corsHeaders: Record<string, string> }
  | { kind: 'ok'; corsHeaders: Record<string, string> };

export type UpgradeDecision =
  { kind: 'reject'; status: 401 | 403 | 421 } | { kind: 'ok'; token: string };

export type AuthorizeResult =
  { kind: 'ok'; caller: Caller } | { kind: 'reject'; status: 401 | 403; audit: AuditEntry | null };

/** A token: 32 random bytes as lowercase hex. One pattern for every token (capabilities.ts). */
export const TOKEN_PATTERN = HOOK_TOKEN_PATTERN;

function header(headers: Headers, name: string): string | undefined {
  const value = (headers as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The Host header must name exactly the loopback address and port the server listens on. */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${String(port)}`;
}

/** No Origin (hook helper, Node clients) or one of the allowed browser origins. */
export function isAllowedOrigin(origin: string | undefined, allowed: readonly string[]): boolean {
  return origin === undefined || allowed.includes(origin);
}

/** Constant-time comparison of a presented token with the expected one. */
export function tokenMatches(presented: string | null | undefined, expected: string): boolean {
  if (presented === null || presented === undefined || !TOKEN_PATTERN.test(presented)) {
    return false;
  }
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The token of an `Authorization: Bearer <hex>` header, or null. */
export function bearerToken(headers: Headers): string | null {
  const match = /^Bearer ([0-9a-f]{64})$/.exec(header(headers, 'authorization') ?? '');
  return match?.[1] ?? null;
}

/** CORS headers for an allowed origin; none without an Origin. */
export function corsHeaders(origin: string | undefined): Record<string, string> {
  return origin === undefined ? {} : { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
}

/** Host, Origin and preflight. The token is checked by `authorize` once the route is known. */
export function checkHttpRequest(
  request: { method: string | undefined; headers: Headers },
  policy: Pick<AuthPolicy, 'port' | 'allowedOrigins'>,
): HttpDecision {
  const { headers } = request;
  if (!isAllowedHost(header(headers, 'host'), policy.port)) return { kind: 'reject', status: 421 };
  const origin = header(headers, 'origin');
  if (!isAllowedOrigin(origin, policy.allowedOrigins)) return { kind: 'reject', status: 403 };
  if (request.method === 'OPTIONS') {
    // A preflight comes from a browser and always carries an Origin.
    if (origin === undefined) return { kind: 'reject', status: 405 };
    return {
      kind: 'preflight',
      corsHeaders: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, DELETE',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      },
    };
  }
  return { kind: 'ok', corsHeaders: corsHeaders(origin) };
}

/**
 * Checks the presented bearer token against the route's capability (spec 1.2). A known token of
 * the wrong kind is 403 with an audit entry; a missing or unknown token is 401 without one.
 */
export function authorize(
  spec: RouteSpec,
  bearer: string | null,
  tokens: { ui(): string; hook: HookTokens },
): AuthorizeResult {
  if (spec.capability === 'none') {
    return { kind: 'ok', caller: { capability: 'none', sessionId: null } };
  }
  const route = `${spec.method} ${spec.path}`;
  const isUi = tokenMatches(bearer, tokens.ui());
  // Always looked up, so the time does not tell whether the ui token matched.
  const session = tokens.hook.sessionFor(bearer);
  if (isUi) {
    if (spec.capability === 'ui') {
      return { kind: 'ok', caller: { capability: 'ui', sessionId: null } };
    }
    const audit: AuditEntry = {
      route,
      presented: 'ui',
      sessionId: null,
      reason: 'ui token on a hook route',
    };
    return { kind: 'reject', status: 403, audit };
  }
  if (session !== null) {
    if (spec.capability === 'hook')
      return { kind: 'ok', caller: { capability: 'hook', sessionId: session } };
    const audit: AuditEntry = {
      route,
      presented: 'hook',
      sessionId: session,
      reason: 'hook token on a ui route',
    };
    return { kind: 'reject', status: 403, audit };
  }
  return { kind: 'reject', status: 401, audit: null };
}

/** The subprotocols a WebSocket client offered, from `Sec-WebSocket-Protocol`. */
export function offeredProtocols(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * Checks a WebSocket upgrade: Host, Origin, the `orchtopus.v1` subprotocol and the token
 * subprotocol `orchtopus.token.<hex>`. Streams are `ui` routes (spec 5.2, raw terminal input):
 * only the ui token opens them, never a hook token. Returns the token used, so a renew can close
 * the stream.
 */
export function checkUpgrade(request: { headers: Headers }, policy: AuthPolicy): UpgradeDecision {
  const { headers } = request;
  if (!isAllowedHost(header(headers, 'host'), policy.port)) return { kind: 'reject', status: 421 };
  if (!isAllowedOrigin(header(headers, 'origin'), policy.allowedOrigins)) {
    return { kind: 'reject', status: 403 };
  }
  const protocols = offeredProtocols(header(headers, 'sec-websocket-protocol'));
  const token = protocols
    .find((p) => p.startsWith(TOKEN_PROTOCOL_PREFIX))
    ?.slice(TOKEN_PROTOCOL_PREFIX.length);
  const expected = policy.token();
  if (!protocols.includes(STREAM_PROTOCOL) || !tokenMatches(token, expected)) {
    return { kind: 'reject', status: 401 };
  }
  return { kind: 'ok', token: expected };
}
