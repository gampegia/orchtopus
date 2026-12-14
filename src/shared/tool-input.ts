// The text a tool input hash is taken of (spec 1.3, amended in fix round 1). The tool name is
// part of it, so the same text as Bash and as PowerShell gives two hashes. The app and the helper
// hash it with `hashToolInput` (hash.ts); the guard hashes the same text with
// `crypto.subtle.digest`. Pure: the guard bundle inlines it.
import { canonicalJson } from './canonical-json';

/** Tools whose input is hashed as the exact command text plus the other fields. */
export const SHELL_TOOLS: readonly string[] = ['Bash', 'PowerShell'];

function fieldsOf(input: unknown): Record<string, unknown> | null {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

/**
 * For shell tools: the tool name, a newline, the exact command text, a newline, then the
 * canonical JSON of every other field except `description` (so `dangerouslyDisableSandbox`,
 * `run_in_background` and `timeout` are bound, and a reworded description is not). For other
 * tools: the tool name, a newline and the canonical JSON of the input. Throws for a shell call
 * without a command text, and for an input canonical JSON cannot carry: neither can be bound to
 * a release.
 */
export function toolInputDigestText(tool: string, input: unknown): string {
  if (!SHELL_TOOLS.includes(tool)) return `${tool}\n${canonicalJson(input)}`;
  const fields = fieldsOf(input);
  const command = fields?.['command'];
  if (fields === null || typeof command !== 'string') {
    throw new TypeError(`toolInputDigestText: ${tool} input has no command text`);
  }
  const rest = Object.fromEntries(
    Object.entries(fields).filter(([key]) => key !== 'command' && key !== 'description'),
  );
  return `${tool}\n${command}\n${canonicalJson(rest)}`;
}

/** The flags of a shell call a card shows; null for a tool that is not a shell. */
export function shellFlags(
  tool: string,
  input: unknown,
): { sandboxOff: boolean; background: boolean } | null {
  if (!SHELL_TOOLS.includes(tool)) return null;
  const fields = fieldsOf(input);
  return {
    sandboxOff: fields?.['dangerouslyDisableSandbox'] === true,
    background: fields?.['run_in_background'] === true,
  };
}
