// The envelope of one hook or status line call (src/shared/hook-envelope.ts). The helper copies
// the plain fields of HOOK_FIELDS and fills the derived ones itself; prompt text and tool input
// never enter an envelope, only their SHA-256. The live body alone adds the memory-only fields.
import { randomUUID } from 'node:crypto';
import { canonicalJson } from '../shared/canonical-json';
import { hashToolInput, sha256Hex } from '../shared/hash';
import {
  envelopeValue,
  HOOK_FIELDS,
  HOOK_PATTERN,
  isShortString,
  MAX_ASSISTANT_MESSAGE_LENGTH,
  MAX_CWD_LENGTH,
  MAX_HOOK_LENGTH,
  MAX_MEMORY_TOOL_INPUT,
  MAX_SESSION_ID_LENGTH,
  type EnvelopeMode,
  type EnvelopeValue,
  type HookEnvelope,
} from '../shared/hook-envelope';
import { SHELL_TOOLS } from '../shared/tool-input';
import { capText } from '../shared/wire-values';
import { child } from './input';

/** Hooks whose envelope carries `input_hash`, so the app can match them to a case. */
const HASHED_HOOKS: ReadonlySet<string> = new Set([
  'PreToolUse',
  'PostToolUse',
  'PermissionDenied',
]);

/** Fields the helper fills itself; a value of the same name in the input is never copied. */
const OWN_FIELDS: ReadonlySet<string> = new Set([
  'blocked',
  'tool_timeout_ms',
  'background_running',
  'input_hash',
  'prompt_sha256',
]);

function shortString(value: unknown, max: number): string | null {
  return isShortString(value, max) ? value : null;
}

function put(fields: Record<string, EnvelopeValue>, key: string, raw: unknown): void {
  if (raw === undefined) return;
  const value = envelopeValue(raw);
  if (value !== undefined) fields[key] = value;
}

/** The derived fields of HOOK_FIELDS (Task 2): hashes and counts, never the raw text. */
function derivedFields(
  hook: string,
  input: Record<string, unknown>,
  fields: Record<string, EnvelopeValue>,
): void {
  const tool = input['tool_name'];
  const toolInput = input['tool_input'];
  if (typeof tool === 'string' && toolInput !== undefined && HASHED_HOOKS.has(hook)) {
    try {
      fields['input_hash'] = hashToolInput(tool, toolInput);
    } catch {
      // A shell call without a command text has no hash; the field is left out.
    }
  }
  const timeout = child(toolInput, 'timeout');
  if (typeof tool === 'string' && SHELL_TOOLS.includes(tool))
    put(fields, 'tool_timeout_ms', timeout);
  const tasks = input['background_tasks'];
  if (hook === 'Stop' && Array.isArray(tasks)) {
    fields['background_running'] = tasks.filter((t) => child(t, 'status') === 'running').length;
  }
  const prompt = input['prompt'];
  if (hook === 'UserPromptSubmit' && typeof prompt === 'string') {
    fields['prompt_sha256'] = sha256Hex(prompt);
  }
}

function hookFields(hook: string, input: Record<string, unknown>): Record<string, EnvelopeValue> {
  const fields: Record<string, EnvelopeValue> = {};
  for (const key of HOOK_FIELDS) if (!OWN_FIELDS.has(key)) put(fields, key, input[key]);
  derivedFields(hook, input, fields);
  return fields;
}

function statuslineFields(input: Record<string, unknown>): Record<string, EnvelopeValue> {
  const fields: Record<string, EnvelopeValue> = {};
  const limits = input['rate_limits'];
  put(fields, 'contextPct', child(input['context_window'], 'used_percentage'));
  put(fields, 'fiveHourPct', child(child(limits, 'five_hour'), 'used_percentage'));
  put(fields, 'fiveHourResetsAt', child(child(limits, 'five_hour'), 'resets_at'));
  put(fields, 'sevenDayPct', child(child(limits, 'seven_day'), 'used_percentage'));
  put(fields, 'sevenDayResetsAt', child(child(limits, 'seven_day'), 'resets_at'));
  put(fields, 'model', child(input['model'], 'id'));
  return fields;
}

export function buildEnvelope(
  mode: EnvelopeMode,
  input: Record<string, unknown>,
  at: Date,
): HookEnvelope | null {
  const hook = mode === 'statusline' ? 'statusline' : input['hook_event_name'];
  if (!isShortString(hook, MAX_HOOK_LENGTH) || !HOOK_PATTERN.test(hook)) return null;
  return {
    v: 1,
    id: randomUUID(),
    at: at.toISOString(),
    mode,
    hook,
    sessionId: shortString(input['session_id'], MAX_SESSION_ID_LENGTH),
    cwd: shortString(input['cwd'], MAX_CWD_LENGTH),
    fields: mode === 'statusline' ? statuslineFields(input) : hookFields(hook, input),
  };
}

/**
 * The tool call of a `PermissionDenied` as the memory-only `tool_input` (M3 wave 1, A1): only
 * when the envelope carries its `input_hash` and `canonicalJson({ tool, input })` is at most
 * MAX_MEMORY_TOOL_INPUT UTF-16 code units. A larger call is not sent, so a large `Write` or
 * `Edit` never pushes the body over the API limit and into the spool.
 */
function memoryToolInput(
  envelope: HookEnvelope,
  input: Record<string, unknown>,
): { tool: string; input: unknown } | null {
  const tool = input['tool_name'];
  const toolInput = input['tool_input'];
  if (envelope.hook !== 'PermissionDenied' || typeof envelope.fields['input_hash'] !== 'string') {
    return null;
  }
  if (typeof tool !== 'string' || toolInput === undefined) return null;
  const value = { tool, input: toolInput };
  try {
    return canonicalJson(value).length <= MAX_MEMORY_TOOL_INPUT ? value : null;
  } catch {
    return null;
  }
}

/**
 * The live request body: the envelope plus the memory-only `last_assistant_message` (Task 2
 * ruling) and `tool_input` (A1). The spool always gets the envelope alone.
 */
export function liveBody(envelope: HookEnvelope, input: Record<string, unknown>): string {
  const memory: Record<string, unknown> = {};
  const message = input['last_assistant_message'];
  if (envelope.hook === 'Stop' && typeof message === 'string') {
    memory['last_assistant_message'] = capText(message, MAX_ASSISTANT_MESSAGE_LENGTH);
  }
  const toolInput = memoryToolInput(envelope, input);
  if (toolInput !== null) memory['tool_input'] = toolInput;
  if (Object.keys(memory).length === 0) return JSON.stringify(envelope);
  return JSON.stringify({ ...envelope, fields: { ...envelope.fields, ...memory } });
}
