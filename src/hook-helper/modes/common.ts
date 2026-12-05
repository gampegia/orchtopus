// Pieces the blocking modes share: the open request, the PreToolUse answers and the text a card
// or park record shows for a call.
import type { OpenCaseRequest } from '../../shared/api-types';
import { PARK_REASON } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import { SHELL_TOOLS } from '../../shared/tool-input';
import { HOLD_DEADLINE_S } from '../../main/timings';
import type { Endpoint } from '../connection';
import { child, commandOf, textOrNull, type ToolCall } from '../input';
import type { HelperResult } from '../io';

export function isShell(tool: string): boolean {
  return SHELL_TOOLS.includes(tool);
}

/** The asker's deadline: helper start + HOLD_DEADLINE_S (spec 2.2). */
export function deadlineOf(startedAt: Date): number {
  return startedAt.getTime() + HOLD_DEADLINE_S * 1000;
}

/** The command of a shell call; for other tools the tool name and the file it touches. */
export function displayText(call: ToolCall): string {
  const command = commandOf(call.toolInput);
  if (isShell(call.tool) && command !== null) return command;
  const file = child(call.toolInput, 'file_path') ?? child(call.toolInput, 'notebook_path');
  return typeof file === 'string' ? `${call.tool} ${file}` : call.tool;
}

export function openRequest(input: {
  kind: OpenCaseRequest['kind'];
  endpoint: Endpoint;
  call: ToolCall;
  toolUseId: string | null;
  inputHash: string;
  askerNonce: string;
  ruleIds: string[];
  deadlineMs: number;
  lookupOnly: boolean;
  permissionSuggestions?: unknown[];
  questions?: unknown[] | null;
}): OpenCaseRequest {
  const command = isShell(input.call.tool) ? commandOf(input.call.toolInput) : null;
  return {
    v: 1,
    kind: input.kind,
    sessionId: input.endpoint.sessionId,
    via: 'helper',
    toolUseId: input.toolUseId,
    tool: input.call.tool,
    input: input.call.toolInput,
    inputHash: input.inputHash,
    cwd: input.call.cwd,
    askerNonce: input.askerNonce,
    commandFull: command,
    commandRedacted: command === null ? null : redact(command),
    description: textOrNull(child(input.call.toolInput, 'description')),
    ruleIds: input.ruleIds,
    permissionSuggestions: input.permissionSuggestions ?? [],
    questions: input.questions ?? null,
    deadlineAt: new Date(input.deadlineMs).toISOString(),
    lookupOnly: input.lookupOnly,
  };
}

export function preToolUseDeny(reason: string): HelperResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  };
}

export function preToolUseAllow(): HelperResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    }),
  };
}

export const PARK_DENY: HelperResult = preToolUseDeny(PARK_REASON);
