// Commands the guard mod runs through `$.process.run` (spec 2.3; K2 passed, K10 passed, so no
// `guard-poll`). Both read their payload from stdin only (quoting, the Windows command-line
// limit) and always exit 0.
//
//   verify      { kind: 'answer' | 'verdict', signed, expect } | { kind: 'hello', sig, nonce,
//               port, pid }, or an array of them → { ok: true, outcome? } | { ok: false, reason }
//               per item. decision-key.pub is read once per run.
//   classify [--session <id>]   { tool, input, cwd, worktree?, projectId?, protectedBranches? }
//               → a Verdict; missing fields come from the session's context.json. Any failure
//               prints a hold with `unreadable-command`.
import type { Verdict } from '../../shared/cases';
import { verifyAnswer, verifyHello, verifyVerdict } from '../../shared/decision-signing';
import { isRecord } from '../../shared/hook-envelope';
import type { VerifyExpect } from '../../shared/signed-types';
import {
  classifyCall,
  readSessionContext,
  UNREADABLE_VERDICT,
  withContext,
} from '../classify-port';
import { readDecisionKey, stateFrom } from '../connection';
import { parseJson, stringList, textOrNull } from '../input';
import type { HelperIo, HelperResult } from '../io';

export type VerifyOutput = { ok: true; outcome?: string } | { ok: false; reason: string };

const MALFORMED: VerifyOutput = { ok: false, reason: 'malformed' };

function expectOf(value: unknown, now: Date): VerifyExpect | null {
  if (!isRecord(value)) return null;
  const askerNonce = textOrNull(value['askerNonce']);
  const sessionId = textOrNull(value['sessionId']);
  const inputHash = textOrNull(value['inputHash']);
  const cwd = textOrNull(value['cwd']);
  const caseId = value['caseId'];
  if (askerNonce === null || sessionId === null || inputHash === null || cwd === null) return null;
  if (caseId !== undefined && textOrNull(caseId) === null) return null;
  return {
    ...(typeof caseId === 'string' ? { caseId } : {}),
    askerNonce,
    sessionId,
    inputHash,
    cwd,
    now,
  };
}

function isPortOrPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function verifyItem(key: string | null, item: unknown, now: Date): VerifyOutput {
  if (!isRecord(item)) return MALFORMED;
  const kind = item['kind'];
  if (kind !== 'answer' && kind !== 'verdict' && kind !== 'hello') return MALFORMED;
  if (key === null) return { ok: false, reason: 'no-key' };
  if (kind === 'hello') {
    const { sig, nonce, port, pid } = item;
    if (typeof sig !== 'string' || textOrNull(nonce) === null) return MALFORMED;
    if (!isPortOrPid(port) || !isPortOrPid(pid)) return MALFORMED;
    return verifyHello(key, sig, { nonce: nonce as string, port, pid })
      ? { ok: true }
      : { ok: false, reason: 'bad-signature' };
  }
  const expect = expectOf(item['expect'], now);
  if (expect === null) return MALFORMED;
  // An answer is bound to its case: without the case id the check would skip it.
  if (kind === 'answer' && expect.caseId === undefined) return MALFORMED;
  if (kind === 'answer') {
    const result = verifyAnswer(key, item['signed'], expect);
    return result.ok ? { ok: true, outcome: result.body.outcome } : result;
  }
  // A verdict carries no case id; verifyVerdict reads only the bound fields.
  const result = verifyVerdict(key, item['signed'], expect);
  return result.ok ? { ok: true, outcome: result.body.verdict.kind } : result;
}

export function runVerify(io: HelperIo): HelperResult {
  const payload = parseJson(io.stdin);
  const paths = stateFrom(io.env);
  const key = paths === null ? null : readDecisionKey(io, paths);
  const now = io.now();
  const output = Array.isArray(payload)
    ? payload.map((item: unknown) => verifyItem(key, item, now))
    : verifyItem(key, payload, now);
  return { exitCode: 0, stdout: JSON.stringify(output) };
}

function sessionArg(argv: readonly string[]): string | null {
  const at = argv.indexOf('--session');
  return at === -1 ? null : (argv[at + 1] ?? null);
}

async function classify(io: HelperIo): Promise<Verdict> {
  const request = parseJson(io.stdin);
  if (!isRecord(request)) return UNREADABLE_VERDICT;
  const tool = textOrNull(request['tool']);
  const cwd = textOrNull(request['cwd']);
  if (tool === null || cwd === null || request['input'] === undefined) return UNREADABLE_VERDICT;
  const sessionId = sessionArg(io.argv) ?? textOrNull(io.env['ORCHTOPUS_SESSION']);
  const paths = stateFrom(io.env);
  const context =
    sessionId === null || paths === null ? null : readSessionContext(io, paths, sessionId);
  const worktree = textOrNull(request['worktree']);
  const projectId = textOrNull(request['projectId']);
  const protectedBranches = stringList(request['protectedBranches']);
  return classifyCall(
    io,
    withContext(
      { tool, input: request['input'], cwd },
      {
        ...(worktree === null ? {} : { worktree }),
        ...(projectId === null ? {} : { projectId }),
        ...(protectedBranches === null ? {} : { protectedBranches }),
      },
      context,
    ),
  );
}

export async function runClassify(io: HelperIo): Promise<HelperResult> {
  let verdict: Verdict;
  try {
    verdict = await classify(io);
  } catch {
    verdict = UNREADABLE_VERDICT;
  }
  return { exitCode: 0, stdout: JSON.stringify(verdict) };
}
