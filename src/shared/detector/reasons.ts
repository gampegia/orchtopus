// Deny reasons (spec 3.5). A hold parks with the one shared park reason, followed by the plain
// text of each held rule, its next step from rules.json and the blast-radius summary when the
// app has one. A hard block's reason is the rule's next step. No command text goes in: the
// reason reaches the model, the event log and the spool.
import { PARK_REASON } from '../park-record';
import { SHIPPED_RULES } from './rules-schema';
import type { Analysis, RuleDef } from './types';

const SHIPPED_BY_ID: ReadonlyMap<string, RuleDef> = new Map(
  SHIPPED_RULES.rules.map((r) => [r.id, r]),
);

/** The reason Claude sees for this analysis; `summary` is the blast radius (Task 9) or null. */
export function composeParkReason(analysis: Analysis, summary: string | null): string {
  const verdict = analysis.verdict;
  if (verdict.kind === 'hard-block') return verdict.reason;
  const lines = [PARK_REASON];
  if (verdict.kind === 'hold') {
    for (const id of verdict.ruleIds) {
      const rule = SHIPPED_BY_ID.get(id);
      if (rule === undefined) {
        // A project rule: its texts live in the project file, not here.
        lines.push(`Project rule ${id}.`);
        continue;
      }
      const next = SHIPPED_RULES.reasons.perRule[id];
      lines.push(`${rule.title}: ${rule.plain}${next === undefined ? '' : ` ${next}`}`);
    }
  }
  if (summary !== null && summary.trim() !== '') lines.push(summary.trim());
  return lines.join('\n');
}
