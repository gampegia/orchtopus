// The text a tool input hash is taken of (spec 1.3). The tool name is part of it, so the same
// text as Bash and as PowerShell gives two hashes. The app and the helper hash it with
// `hashToolInput` (hash.ts); the guard hashes the same text with `crypto.subtle.digest`.
// Pure: the guard bundle inlines it.
import { canonicalJson } from './canonical-json';

/** Tools whose input is hashed as the exact command text. */
export const SHELL_TOOLS: readonly string[] = ['Bash', 'PowerShell'];

/**
 * The tool name, a newline, then for shell tools the exact command text and for other tools
 * the canonical JSON of the input. Throws for a shell call without a command text, and for an
 * input canonical JSON cannot carry: neither can be bound to a release.
 */
export function toolInputDigestText(tool: string, input: unknown): string {
  if (SHELL_TOOLS.includes(tool)) {
    const command =
      typeof input === 'object' && input !== null
        ? (input as Record<string, unknown>)['command']
        : undefined;
    if (typeof command !== 'string') {
      throw new TypeError(`toolInputDigestText: ${tool} input has no command text`);
    }
    return `${tool}\n${command}`;
  }
  return `${tool}\n${canonicalJson(input)}`;
}
