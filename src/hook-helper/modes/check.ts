// `check`: PreToolUse on shell tools and on edit tools (spec 2.1, 2.2). Check order: PR block
// (local, until Task 20a puts it in the detector), then the detector; a pass prints nothing, a
// hard block denies with its reason, a hold opens or joins the danger case and waits. Only a
// verified signed allow passes. "closed", 409, an answer that does not verify, an unreachable
// app, the deadline and any error deny with the park reason; the deadline and an unreachable
// app also write a park record first. Danger never falls through to the terminal prompt.
import { hashToolInput } from '../../shared/hash';
import { PARK_REASON, type ParkRecordReason } from '../../shared/park-record';
import { detectPrCommand, PR_BLOCK_REASON } from '../../shared/pr-block';
import type { AnswerBody } from '../../shared/signed-types';
import { capText } from '../../shared/wire-values';
import { classifyCall, helperParserHost, readSessionContext, withContext } from '../classify-port';
import { endpointFrom, type Endpoint } from '../connection';
import { holdCase } from '../hold';
import { child, commandOf, readToolCall, type ToolCall } from '../input';
import { BLOCK_EXIT, type HelperIo, type HelperResult } from '../io';
import { spoolBlocked, writeParkRecord } from '../park-spool';
import {
  deadlineOf,
  displayText,
  isShell,
  openRequest,
  PARK_DENY,
  preToolUseAllow,
  preToolUseDeny,
} from './common';

const UNREADABLE: HelperResult = {
  exitCode: BLOCK_EXIT,
  stdout: '',
  stderr: 'Orchtopus could not read this tool call, so it blocked it.',
};

/** The longest user note a deny carries; a longer one is cut and marked. */
export const DENY_NOTE_MAX = 2_000;

/**
 * The helper builds the deny itself. From a verified signed deny it takes only the reason
 * string (the user's note), when it is a non-empty string, capped; anything else is the park
 * reason.
 */
function denyReason(body: AnswerBody): string {
  if (body.outcome !== 'deny') return PARK_REASON;
  const reason = child(child(body.hookOutput, 'hookSpecificOutput'), 'permissionDecisionReason');
  return typeof reason === 'string' && reason.trim() !== ''
    ? capText(reason, DENY_NOTE_MAX)
    : PARK_REASON;
}

async function park(
  io: HelperIo,
  endpoint: Endpoint,
  call: ToolCall,
  inputHash: string,
  ruleIds: string[],
  reason: ParkRecordReason,
): Promise<HelperResult> {
  // The record comes first: the deny after it may be the last thing this process does.
  await writeParkRecord(endpoint.paths, {
    id: io.nonce(),
    at: io.now(),
    sessionId: endpoint.sessionId,
    cwd: call.cwd,
    tool: call.tool,
    toolUseId: call.toolUseId,
    inputHash,
    displayText: displayText(call),
    ruleIds,
    reason,
  });
  return PARK_DENY;
}

async function check(io: HelperIo, startedAt: Date): Promise<HelperResult> {
  const call = readToolCall(io.stdin);
  if (call === null) return UNREADABLE;
  const endpoint = endpointFrom(io.env);
  if (isShell(call.tool)) {
    const command = commandOf(call.toolInput);
    // A shell call without a command text cannot be bound to a release (Task 2 ruling).
    if (command === null) return PARK_DENY;
    const shellTool = call.tool === 'PowerShell' ? 'PowerShell' : 'Bash';
    const match = await detectPrCommand(
      command,
      shellTool,
      io.parsers ?? helperParserHost(endpoint?.paths ?? null),
    );
    if (match !== null && match.kind !== 'unreadable' && match.kind !== 'too-deep') {
      spoolBlocked(io, call.payload, match.kind);
      return preToolUseDeny(PR_BLOCK_REASON);
    }
  }
  const inputHash = hashToolInput(call.tool, call.toolInput);
  const context =
    endpoint === null ? null : readSessionContext(io, endpoint.paths, endpoint.sessionId);
  const verdict = await classifyCall(
    io,
    withContext({ tool: call.tool, input: call.toolInput, cwd: call.cwd }, {}, context),
  );
  if (verdict.kind === 'pass') return { exitCode: 0, stdout: '' };
  if (verdict.kind === 'hard-block') return preToolUseDeny(verdict.reason);
  // Without a session the case cannot be opened, and a park record cannot name its session.
  if (endpoint === null) return PARK_DENY;

  const deadlineMs = deadlineOf(startedAt);
  const request = openRequest({
    kind: 'danger',
    endpoint,
    call,
    toolUseId: call.toolUseId,
    inputHash,
    askerNonce: io.nonce(),
    ruleIds: verdict.ruleIds,
    deadlineMs,
    lookupOnly: false,
  });
  const result = await holdCase(io, endpoint, request, deadlineMs);
  switch (result.kind) {
    case 'answer':
      return result.body.outcome === 'allow'
        ? preToolUseAllow()
        : preToolUseDeny(denyReason(result.body));
    case 'unreachable':
      return park(io, endpoint, call, inputHash, verdict.ruleIds, 'app-unreachable');
    case 'deadline':
      return park(io, endpoint, call, inputHash, verdict.ruleIds, 'deadline');
    case 'closed':
    case 'refused':
      return PARK_DENY;
  }
}

export async function runCheck(io: HelperIo, startedAt: Date): Promise<HelperResult> {
  try {
    return await check(io, startedAt);
  } catch {
    return PARK_DENY;
  }
}
