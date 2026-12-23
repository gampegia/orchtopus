// The envelope the hook helper sends to the local API (or appends to the spool) for every hook
// and status line call. Shared by the helper bundle and the app, so it imports only pure
// modules: the helper must start fast and must not pull in zod.
//
// Only the fields the app needs are kept. Prompt text, tool input and transcript paths never
// enter an envelope.
import { canonicalJson } from './canonical-json';
import { redact, REDACTED } from './redact';
import { capText, isIsoTime, isSha256Hex, TRUNCATED_MARKER } from './wire-values';

export type EnvelopeMode = 'hook' | 'statusline';

export type EnvelopeValue = string | number | boolean | null;

export interface HookEnvelope {
  v: 1;
  /** Made by the helper; becomes the event id, so a spooled envelope is imported once. */
  id: string;
  at: string;
  mode: EnvelopeMode;
  /** Hook event name (`SessionStart`, `Stop`, …) or `statusline`. */
  hook: string;
  /** Claude Code's session id, when the input carried one. */
  sessionId: string | null;
  cwd: string | null;
  fields: Record<string, EnvelopeValue>;
}

/**
 * Fields kept from a hook input. The helper copies plain values as they are (`reason` redacted
 * and capped, see `hookFieldValue`) and fills the derived ones itself; the raw `tool_input` and
 * `prompt` never enter an envelope.
 */
export const HOOK_FIELDS = [
  'source',
  'tool_name',
  'notification_type',
  'reason',
  'stop_hook_active',
  'permission_mode',
  // Set by the PR block (Task 7): the matched command kind.
  'blocked',
  // M2. Raw from the input; `PermissionRequest` has none (K7).
  'tool_use_id',
  // M2, derived: `tool_input.timeout` of a shell call, in milliseconds.
  'tool_timeout_ms',
  // M2, derived: the number of `Stop.background_tasks` with status `running`.
  'background_running',
  // M2, derived: `hashToolInput(tool_name, tool_input)` for PreToolUse, PostToolUse and
  // PermissionDenied (A1).
  'input_hash',
  // M2, derived: SHA-256 of the UserPromptSubmit prompt; the prompt itself is never kept.
  'prompt_sha256',
] as const;

/** Kept fields that must be a SHA-256 digest (64 lowercase hex); anything else is dropped. */
const DIGEST_FIELDS: ReadonlySet<string> = new Set(['input_hash', 'prompt_sha256']);

/**
 * Fields the hooks route reads from the raw request body and keeps in memory only: never in an
 * envelope, the event log or the spool. `parseEnvelope` drops them.
 */
export const MEMORY_ONLY_FIELDS = ['last_assistant_message', 'tool_input'] as const;

export interface MemoryOnlyFields {
  /** `Stop.last_assistant_message`, capped at `MAX_ASSISTANT_MESSAGE_LENGTH`. */
  last_assistant_message?: string;
  /**
   * M3 wave 1 (A1): the tool call of a `PermissionDenied`, within `MAX_MEMORY_TOOL_INPUT`. The
   * hooks route keeps it only when it hashes to the envelope's `input_hash` under its `tool_name`.
   */
  tool_input?: { tool: string; input: unknown };
}

/** Cap of `last_assistant_message` in UTF-16 code units, marker included. */
export const MAX_ASSISTANT_MESSAGE_LENGTH = 16_000;

/** Cap of `tool_input`: UTF-16 code units of `canonicalJson({ tool, input })` (M3 wave 1). */
export const MAX_MEMORY_TOOL_INPUT = 16_000;
export { TRUNCATED_MARKER };

/**
 * `{ tool, input }` when `tool` is a string, `input` is present and
 * `canonicalJson({ tool, input })` is at most MAX_MEMORY_TOOL_INPUT UTF-16 code units; else null.
 * The one shape and cap check of the hook helper (sender) and the hooks route (receiver), so the
 * two agree by construction. Whether it belongs to the envelope is the hooks route's check.
 */
export function memoryToolInputOf(
  tool: unknown,
  input: unknown,
): { tool: string; input: unknown } | null {
  if (typeof tool !== 'string' || input === undefined) return null;
  try {
    return canonicalJson({ tool, input }).length <= MAX_MEMORY_TOOL_INPUT ? { tool, input } : null;
  } catch {
    return null;
  }
}

function toolInputOf(value: unknown): { tool: string; input: unknown } | null {
  return isRecord(value) ? memoryToolInputOf(value['tool'], value['input']) : null;
}

/** The memory-only fields of a raw hook request body (`{ ..., fields: { ... } }`). */
export function memoryOnlyFields(body: unknown): MemoryOnlyFields {
  const fields = isRecord(body) ? body['fields'] : undefined;
  if (!isRecord(fields)) return {};
  const memory: MemoryOnlyFields = {};
  const message = fields['last_assistant_message'];
  if (typeof message === 'string') {
    memory.last_assistant_message = capText(message, MAX_ASSISTANT_MESSAGE_LENGTH);
  }
  const toolInput = toolInputOf(fields['tool_input']);
  if (toolInput !== null) memory.tool_input = toolInput;
  return memory;
}

/** Fields kept from a status line input, under the names the app uses. */
export const STATUSLINE_FIELDS = [
  'contextPct',
  'fiveHourPct',
  'fiveHourResetsAt',
  'sevenDayPct',
  'sevenDayResetsAt',
  'model',
] as const;

const KEPT_FIELDS: ReadonlySet<string> = new Set<string>([...HOOK_FIELDS, ...STATUSLINE_FIELDS]);

/**
 * Caps that keep one spool line and one API body small. They count characters, not bytes: a
 * long non-ASCII cwd can make a line a few KiB, which is fine (see spool-append.ts).
 */
export const MAX_ID_LENGTH = 64;
export const MAX_HOOK_LENGTH = 64;
export const MAX_SESSION_ID_LENGTH = 128;
export const MAX_CWD_LENGTH = 1024;
export const MAX_FIELD_LENGTH = 256;

/**
 * The longest `reason` that is redacted, in UTF-16 code units. `redact` runs out of stack on a
 * text of about 10 million characters, and the throw would lose the whole event.
 */
export const MAX_REASON_INPUT_LENGTH = 100_000;
/** Stored for a longer reason: nothing of its text, because a cut before `redact` could split a token. */
const OVERSIZED_REASON = `${REDACTED}${TRUNCATED_MARKER}`;

const ID_PATTERN = /^[A-Za-z0-9-]+$/;
/** The shape of a Claude Code session id (a UUID), as the installed CLI reports it. */
const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isClaudeSessionId(value: string): boolean {
  return CLAUDE_SESSION_ID.test(value);
}

/** True for the SessionStart envelope of `/clear`. */
export function isClearEnvelope(envelope: HookEnvelope): boolean {
  return envelope.hook === 'SessionStart' && envelope.fields['source'] === 'clear';
}

/**
 * How far an envelope time may be ahead of the app clock. The helper runs on the same machine;
 * a time far ahead would shut out later envelopes in the time guards of the projections.
 */
export const MAX_ENVELOPE_AHEAD_MS = 5 * 60_000;

export function isTooFarAhead(envelope: HookEnvelope, now: number): boolean {
  return Date.parse(envelope.at) > now + MAX_ENVELOPE_AHEAD_MS;
}

/** A hook event name as an envelope carries it. */
export const HOOK_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isShortString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function optionalString(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  return isShortString(value, max) ? value : undefined;
}

/** A plain value as kept in `fields`; undefined when the value is not one. */
function envelopeValue(value: unknown): EnvelopeValue | undefined {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value.length <= MAX_FIELD_LENGTH ? value : undefined;
  return undefined;
}

/**
 * The value kept under `key`; undefined when there is none. A text `reason` is free text of the
 * CLI, so it is redacted and then cut to MAX_FIELD_LENGTH (M3 wave 1, D1), in this order: a
 * token across the cut would otherwise stay in part. Over MAX_REASON_INPUT_LENGTH it becomes a
 * fixed text.
 *
 * The hook helper (sender) and `parseEnvelope` (receiver, live body and spool line alike) apply
 * this same rule one after the other. The second pass can still change the value: it redacts a
 * cut marker that follows a secret name (`KEY= [truncated]`). The receiver's value is stored.
 */
export function hookFieldValue(key: string, raw: unknown): EnvelopeValue | undefined {
  if (key === 'reason' && typeof raw === 'string') {
    if (raw.length > MAX_REASON_INPUT_LENGTH) return OVERSIZED_REASON;
    return capText(redact(raw), MAX_FIELD_LENGTH);
  }
  return envelopeValue(raw);
}

/**
 * Checks an envelope from the API body or a spool line. Returns null when it is not one.
 * Unknown or non-plain fields are dropped, so nothing outside the kept list reaches the log;
 * memory-only fields are never kept (see `memoryOnlyFields`).
 */
export function parseEnvelope(value: unknown): HookEnvelope | null {
  if (!isRecord(value) || value['v'] !== 1) return null;
  const { id, at, mode, hook } = value;
  if (!isShortString(id, MAX_ID_LENGTH) || !ID_PATTERN.test(id)) return null;
  if (!isIsoTime(at)) return null;
  if (mode !== 'hook' && mode !== 'statusline') return null;
  if (!isShortString(hook, MAX_HOOK_LENGTH) || !HOOK_PATTERN.test(hook)) return null;
  const sessionId = optionalString(value['sessionId'], MAX_SESSION_ID_LENGTH);
  const cwd = optionalString(value['cwd'], MAX_CWD_LENGTH);
  if (sessionId === undefined || cwd === undefined) return null;
  const rawFields = value['fields'];
  if (!isRecord(rawFields)) return null;
  const fields: Record<string, EnvelopeValue> = {};
  for (const [key, raw] of Object.entries(rawFields)) {
    if (!KEPT_FIELDS.has(key)) continue;
    if (DIGEST_FIELDS.has(key) && !isSha256Hex(raw)) continue;
    const kept = hookFieldValue(key, raw);
    if (kept !== undefined) fields[key] = kept;
  }
  return { v: 1, id, at, mode, hook, sessionId, cwd, fields };
}
