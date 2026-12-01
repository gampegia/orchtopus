// Reading what Claude Code and the guard send on stdin. Claude Code sends one line of compact
// JSON (K7); a BOM or CRLF line ends are accepted all the same.
import { isRecord } from '../shared/hook-envelope';

/** The text without a leading byte order mark (U+FEFF). */
export function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** The JSON value of the text, or undefined when it is not JSON. A leading BOM is ignored. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(withoutBom(text)) as unknown;
  } catch {
    return undefined;
  }
}

/** The JSON object of the text, or null when it is not one. */
export function parseObject(text: string): Record<string, unknown> | null {
  const value = parseJson(text);
  return isRecord(value) ? value : null;
}

export function child(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

export function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** A tool call as the blocking hooks see it (`PreToolUse`, `PermissionRequest`, skill shell). */
export interface ToolCall {
  /** The whole hook payload. */
  payload: Record<string, unknown>;
  tool: string;
  toolInput: unknown;
  cwd: string;
  toolUseId: string | null;
}

/** Null when the payload has no tool name or no cwd: the call cannot be bound to a case. */
export function readToolCall(stdin: string): ToolCall | null {
  const input = parseObject(stdin);
  if (input === null) return null;
  const tool = textOrNull(input['tool_name']);
  const cwd = textOrNull(input['cwd']);
  if (tool === null || cwd === null) return null;
  return {
    payload: input,
    tool,
    toolInput: input['tool_input'],
    cwd,
    toolUseId: textOrNull(input['tool_use_id']),
  };
}

/** A copy of the value when it is an array of strings, else null. */
export function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? [...value]
    : null;
}

/** The command text of a shell call, or null when the input has none. */
export function commandOf(toolInput: unknown): string | null {
  const command = child(toolInput, 'command');
  return typeof command === 'string' ? command : null;
}
