// Finding the app and checking it is the app (spec 1.2, 1.3, 5.1). The helper knows only
// ORCHTOPUS_STATE and ORCHTOPUS_SESSION; everything else it reads from the state folder at each
// check: api.json (port and pid), decision-key.pub (verify) and its own session's hook token.
// No token leaves before a hello signed with the current decision key is verified.
import { isAbsolute } from 'node:path';
import { hookTokenFile, statePaths, type StatePaths } from '../main/data-folder';
import type { HelloResponse } from '../shared/api-types';
import { HOOK_TOKEN_PATTERN } from '../shared/capabilities';
import { verifyAnswer, verifyHello } from '../shared/decision-signing';
import { isSafeId } from '../shared/state-layout';
import type { AnswerBody, VerifyExpect, VerifyResult } from '../shared/signed-types';
import type { HelperIo } from './io';
import { child, parseObject } from './input';
import { withTimeout, type HttpResponse } from './transport';

export const HELLO_PATH = '/v1/hello';

/** Where this helper's session lives. */
export interface Endpoint {
  paths: StatePaths;
  sessionId: string;
}

/** An app that passed the hello check: its port and pid as api.json named them. */
export interface Connection {
  endpoint: Endpoint;
  port: number;
  pid: number;
}

/**
 * The state folder from ORCHTOPUS_STATE only. It must be an absolute path on a local drive: a
 * path that starts with a slash or backslash (a UNC share, a `\\?\` device path, a
 * drive-relative path) is refused.
 */
export function stateFrom(env: HelperIo['env']): StatePaths | null {
  const root = env['ORCHTOPUS_STATE'];
  if (root === undefined || root === '' || !isAbsolute(root)) return null;
  if (/^[\\/]/.test(root)) return null;
  return statePaths(root);
}

/** Null without a state folder or without a safe ORCHTOPUS_SESSION: the app is not reachable. */
export function endpointFrom(env: HelperIo['env']): Endpoint | null {
  const paths = stateFrom(env);
  const sessionId = env['ORCHTOPUS_SESSION'];
  if (paths === null || sessionId === undefined || !isSafeId(sessionId)) return null;
  return { paths, sessionId };
}

/** True when a process with this pid runs. EPERM means it runs under another user. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 'EPERM';
  }
}

function readText(io: HelperIo, file: string): string | null {
  try {
    return io.readFile(file);
  } catch {
    return null;
  }
}

/** Port and pid of api.json, or null when the file is missing or damaged or its app is gone. */
function readApiFile(io: HelperIo, paths: StatePaths): { port: number; pid: number } | null {
  const text = readText(io, paths.apiFile);
  const value = text === null ? null : parseObject(text);
  const port = child(value, 'port');
  const pid = child(value, 'pid');
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return null;
  // A crash leaves api.json behind, and another program may listen on its port now.
  return isProcessAlive(pid) ? { port, pid } : null;
}

/** The public key, read at each check (never cached): after a restart it changes. */
export function readDecisionKey(io: HelperIo, paths: StatePaths): string | null {
  const text = readText(io, paths.decisionKeyFile);
  return text === null || text.trim() === '' ? null : text;
}

/** The session's hook token, read at each request; null when missing or not a token. */
export function readToken(io: HelperIo, endpoint: Endpoint): string | null {
  const text = readText(io, hookTokenFile(endpoint.paths, endpoint.sessionId));
  const token = text?.trim() ?? '';
  return HOOK_TOKEN_PATTERN.test(token) ? token : null;
}

export function baseUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}`;
}

function isHelloResponse(value: unknown): value is HelloResponse {
  return (
    child(value, 'v') === 1 &&
    typeof child(value, 'port') === 'number' &&
    typeof child(value, 'pid') === 'number' &&
    typeof child(value, 'sig') === 'string'
  );
}

/**
 * Reads api.json and runs the hello check: a fresh nonce, no token, and a signature over nonce,
 * port and pid that verifies against decision-key.pub. Null means "app not reachable".
 */
export async function connect(
  io: HelperIo,
  endpoint: Endpoint,
  timeoutMs: number,
): Promise<Connection | null> {
  const api = readApiFile(io, endpoint.paths);
  if (api === null) return null;
  const nonce = io.nonce();
  let response: HttpResponse;
  try {
    const url = `${baseUrl(api.port)}${HELLO_PATH}?nonce=${encodeURIComponent(nonce)}`;
    response = await withTimeout(io.get(url, null, timeoutMs), timeoutMs);
  } catch {
    return null;
  }
  if (response.status !== 200) return null;
  const hello = parseObject(response.body);
  if (!isHelloResponse(hello) || hello.port !== api.port || hello.pid !== api.pid) return null;
  const key = readDecisionKey(io, endpoint.paths);
  if (key === null || !verifyHello(key, hello.sig, { nonce, port: api.port, pid: api.pid })) {
    return null;
  }
  return { endpoint, port: api.port, pid: api.pid };
}

export class NoTokenError extends Error {
  constructor() {
    super('no hook token');
  }
}

/** A token-bearing request to a connected app; the token is read from its file right now. */
export async function sendHook(
  io: HelperIo,
  connection: Connection,
  method: 'GET' | 'POST',
  path: string,
  body: string | null,
  timeoutMs: number,
): Promise<HttpResponse> {
  const token = readToken(io, connection.endpoint);
  if (token === null) throw new NoTokenError();
  const url = `${baseUrl(connection.port)}${path}`;
  const call =
    method === 'GET' ? io.get(url, token, timeoutMs) : io.post(url, token, body ?? '', timeoutMs);
  return withTimeout(call, timeoutMs);
}

/** `verifyAnswer` against decision-key.pub as it is on disk now. */
export function checkAnswer(
  io: HelperIo,
  paths: StatePaths,
  signed: unknown,
  expect: VerifyExpect,
): VerifyResult<AnswerBody> | { ok: false; reason: 'no-key' } {
  const key = readDecisionKey(io, paths);
  if (key === null) return { ok: false, reason: 'no-key' };
  return verifyAnswer(key, signed, expect);
}
