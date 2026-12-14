// `skill-check`: PreSkillShellCommand (spec 2.1, 2.2). Its hook timeout is 10 s and it can
// only block, so it runs check order steps 1 to 3 and never waits: PR → block; the detector's
// pass → exit 0; hard block → block; hold → one `lookupOnly` request, and only a verified signed
// allow (a release for this call) passes. Everything else blocks with exit 2 and a reason that
// names the next step. The whole mode stays within 5 s, each request within 3 s.
import { hashToolInput } from '../../shared/hash';
import { detectPrCommand } from '../../shared/pr-block';
import { classifyCall, helperParserHost, readSessionContext, withContext } from '../classify-port';
import { endpointFrom } from '../connection';
import { lookupCase } from '../hold';
import { commandOf, readToolCall } from '../input';
import { BLOCK_EXIT, type HelperIo, type HelperResult } from '../io';
import { spoolBlocked } from '../park-spool';
import { deadlineOf, openRequest } from './common';

/** The whole mode stays under 5 s of its 10 s hook timeout (plan Task 10). */
export const SKILL_BUDGET_MS = 4_500;
/** Each request of the mode: "HTTP timeout 3 s" (plan Task 10). */
export const SKILL_REQUEST_TIMEOUT_MS = 3_000;

const NEXT_STEP =
  'Do not retry it inside the skill: run it as a normal command so the user can allow it.';

function block(why: string): HelperResult {
  return {
    exitCode: BLOCK_EXIT,
    stdout: '',
    stderr: `Orchtopus blocked this skill shell command: ${why} ${NEXT_STEP}`,
  };
}

async function skillCheck(io: HelperIo, startedAt: Date): Promise<HelperResult> {
  const call = readToolCall(io.stdin);
  const command = call === null ? null : commandOf(call.toolInput);
  if (call === null || command === null) return block('it could not read the command.');
  const endpoint = endpointFrom(io.env);
  const shellTool = call.tool === 'PowerShell' ? 'PowerShell' : 'Bash';
  const match = await detectPrCommand(
    command,
    shellTool,
    io.parsers ?? helperParserHost(endpoint?.paths ?? null),
  );
  if (match !== null && match.kind !== 'unreadable' && match.kind !== 'too-deep') {
    spoolBlocked(io, call.payload, match.kind);
    return block('sessions do not create or merge pull requests.');
  }
  const inputHash = hashToolInput(call.tool, call.toolInput);
  const context =
    endpoint === null ? null : readSessionContext(io, endpoint.paths, endpoint.sessionId);
  const verdict = await classifyCall(
    io,
    withContext({ tool: call.tool, input: call.toolInput, cwd: call.cwd }, {}, context),
  );
  if (verdict.kind === 'pass') return { exitCode: 0, stdout: '' };
  if (verdict.kind === 'hard-block') {
    spoolBlocked(io, call.payload, 'hard-block');
    return block(verdict.reason);
  }
  const why = 'it needs the user to allow it.';
  if (endpoint === null) {
    spoolBlocked(io, call.payload, 'danger');
    return block(why);
  }
  const request = openRequest({
    kind: 'danger',
    endpoint,
    call,
    toolUseId: call.toolUseId,
    inputHash,
    askerNonce: io.nonce(),
    ruleIds: verdict.ruleIds,
    deadlineMs: deadlineOf(startedAt),
    lookupOnly: true,
  });
  const found = await lookupCase(io, endpoint, request, SKILL_BUDGET_MS, SKILL_REQUEST_TIMEOUT_MS);
  if (found.kind === 'answer' && found.body.outcome === 'allow') return { exitCode: 0, stdout: '' };
  // A lookup the app refused (401, 403, other 4xx) is final: nothing of it goes to the spool.
  if (found.kind !== 'failed' || found.refused !== true) spoolBlocked(io, call.payload, 'danger');
  return block(why);
}

export async function runSkillCheck(io: HelperIo, startedAt: Date): Promise<HelperResult> {
  try {
    return await skillCheck(io, startedAt);
  } catch {
    return block('the check failed.');
  }
}
