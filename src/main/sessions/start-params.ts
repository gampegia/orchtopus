// The first prompt is never stored verbatim (spec 5.4): `action.started` keeps its SHA-256 and
// length; the text stays in memory until the `claude-bg` step is done. Migration 4 rewrites
// older logs to the same shape.
import { sha256Hex } from '../../shared/hash';
import type { StartSessionInput } from './session-service';

/** A start input as the action log keeps it. */
export type StoredStartParams = Omit<StartSessionInput, 'prompt'> & {
  promptSha256: string | null;
  promptLength: number;
};

/** Splits a start input into what is logged and the prompt text kept in memory. */
export function splitStartParams(input: StartSessionInput): {
  stored: StoredStartParams;
  prompt: string | null;
} {
  const { prompt, ...rest } = input;
  return {
    stored: {
      ...rest,
      promptSha256: prompt === null ? null : sha256Hex(prompt),
      promptLength: prompt === null ? 0 : prompt.length,
    },
    prompt,
  };
}
