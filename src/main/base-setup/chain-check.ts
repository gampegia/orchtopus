// The run-time chain check (spec 2.4): every Orchtopus session writes a --debug-file, and the
// app reads only its chain lines. A deciding mod that runs ahead of the guard stops the session;
// the next start uses fallback C for it.
//
// Line form (Observed in the mods-guard spike and T1 on 2.1.332,
// docs/spikes/2026-11-29-mods-guard.md and docs/spikes/2026-11-30-m2-open-tests.md):
// `hooks module <id>, <id> <event> settled ...`, the ids in chain order. Only events with a
// deciding pattern count. Claude Code's own built-ins (isBuiltInModId: `@builtin`, or a bare
// `cc-plugin-*` id) are not user mods and are ignored.
import { DECIDING_PATTERNS, isBuiltInModId } from './fallback-c';

/** The guard's plugin id: the first --plugin-dir, named orchtopus-guard (spec 2.3). */
export const GUARD_ID = 'orchtopus-guard@inline';

/** Events the guard itself hooks: a chain of one of these without the guard is wrong. */
const GUARD_EVENTS: readonly string[] = [
  'tool.call',
  'tool.check',
  'tool.judge',
  'tool.run',
  'plugin.register',
];

/**
 * A debug line of the T1 form: `<timestamp> [DEBUG] hooks module <ids> <event> settled ...`.
 * Anchored at the line start, so text a tool printed (and the debug log echoed) cannot pass
 * as a chain line in the middle of another line.
 */
const CHAIN_LINE = /^\S+ \[DEBUG\] hooks module (.+?) (\S+) settled\b/;

export interface ChainCheck {
  /** Non-built-in mod ids seen ahead of the guard, each once, in order. */
  aheadOfGuard: string[];
  /** Chain lines of a deciding event read; 0 means the order is not verified. */
  linesSeen: number;
}

export function checkChain(logText: string): ChainCheck {
  const ahead: string[] = [];
  let linesSeen = 0;
  for (const line of logText.split(/\r?\n/)) {
    const match = CHAIN_LINE.exec(line);
    const event = match?.[2];
    if (match === null || event === undefined) continue;
    if (!(DECIDING_PATTERNS as readonly string[]).includes(event)) continue;
    linesSeen += 1;
    const ids = (match[1] ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== '');
    const guardAt = ids.indexOf(GUARD_ID);
    let before: string[];
    if (guardAt >= 0) before = ids.slice(0, guardAt);
    else if (GUARD_EVENTS.includes(event)) before = ids;
    else before = [];
    for (const id of before) {
      if (!isBuiltInModId(id) && !ahead.includes(id)) ahead.push(id);
    }
  }
  return { aheadOfGuard: ahead, linesSeen };
}
