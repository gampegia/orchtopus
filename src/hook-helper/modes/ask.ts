// `ask`: the PermissionRequest hook (spec 1.5, 2.1). Opens a `permission` case, or a `question`
// case for AskUserQuestion, and long-polls. It prints only the signed `hookOutput` of a verified
// allow or deny, after a shape check. Anything else (no decision, "closed", an answer that does
// not verify, an unreachable app, the deadline, an error) is exit 0 with no output, so Claude
// Code's own terminal prompt stays the answer.
import { hashToolInput } from '../../shared/hash';
import type { AnswerBody } from '../../shared/signed-types';
import { endpointFrom } from '../connection';
import { holdCase } from '../hold';
import { child, readToolCall } from '../input';
import type { HelperIo, HelperResult } from '../io';
import { deadlineOf, openRequest } from './common';

const NO_DECISION: HelperResult = { exitCode: 0, stdout: '' };

/**
 * A PermissionRequest answer whose behavior is the signed outcome. Rules it adds go to the
 * session only (never a settings file, spec 2.6), and only a question may change the input.
 */
function printable(body: AnswerBody, tool: string): string | null {
  if (body.outcome !== 'allow' && body.outcome !== 'deny') return null;
  const specific = child(body.hookOutput, 'hookSpecificOutput');
  if (child(specific, 'hookEventName') !== 'PermissionRequest') return null;
  const decision = child(specific, 'decision');
  if (child(decision, 'behavior') !== body.outcome) return null;
  const permissions = child(decision, 'updatedPermissions');
  if (permissions !== undefined) {
    if (!Array.isArray(permissions)) return null;
    // Only "add rules for this session"; never another update type (setMode, …) or a file.
    const sessionRules = (p: unknown): boolean =>
      child(p, 'type') === 'addRules' && child(p, 'destination') === 'session';
    if (!permissions.every(sessionRules)) return null;
  }
  if (child(decision, 'updatedInput') !== undefined && tool !== 'AskUserQuestion') return null;
  return JSON.stringify(body.hookOutput);
}

async function ask(io: HelperIo, startedAt: Date): Promise<HelperResult> {
  const call = readToolCall(io.stdin);
  if (call === null) return NO_DECISION;
  const inputHash = hashToolInput(call.tool, call.toolInput);
  const endpoint = endpointFrom(io.env);
  if (endpoint === null) return NO_DECISION;
  const question = call.tool === 'AskUserQuestion';
  const questions = child(call.toolInput, 'questions');
  const suggestions = call.payload['permission_suggestions'];
  const deadlineMs = deadlineOf(startedAt);
  const request = openRequest({
    kind: question ? 'question' : 'permission',
    endpoint,
    call,
    // PermissionRequest carries no tool_use_id (K7): the key uses input hash, cwd and nonce.
    toolUseId: null,
    inputHash,
    askerNonce: io.nonce(),
    ruleIds: [],
    deadlineMs,
    lookupOnly: false,
    permissionSuggestions: Array.isArray(suggestions) ? (suggestions as unknown[]) : [],
    questions: question && Array.isArray(questions) ? (questions as unknown[]) : null,
  });
  const result = await holdCase(io, endpoint, request, deadlineMs);
  if (result.kind !== 'answer') return NO_DECISION;
  const stdout = printable(result.body, call.tool);
  return stdout === null ? NO_DECISION : { exitCode: 0, stdout };
}

export async function runAsk(io: HelperIo, startedAt: Date): Promise<HelperResult> {
  try {
    return await ask(io, startedAt);
  } catch {
    return NO_DECISION;
  }
}
