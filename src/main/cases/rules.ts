// "Always allow in this project" rule store (spec 2.6, 5.4): stable ids, schema version,
// `rule.added` and `rule.removed` events, and refusal checks (empty, NUL, secret-shaped, or
// matching a dangerous command).
import { randomUUID } from 'node:crypto';
import { isSecretShaped } from '../../shared/redact';
import { HttpError } from '../api/router';
import type { Store } from '../store/event-log';
import { listRules } from '../store/projections';
import type { RuleStore } from './types';

export interface RuleStoreDeps {
  store: Store;
  clock: () => Date;
  /** The danger check of a rule (Task 9); required, so always-allow never fails open. */
  checkRule: (
    ruleText: string,
    ctx: { cwd: string; worktree: string; projectId: string; fullCommand?: string },
  ) => Promise<string | null>;
}

const RULE_VERSION = 1;

/** The refusal of a rule that would allow every call of a tool (spec 2.6, 2.7). */
export const WHOLE_TOOL_REFUSAL = 'The rule must name a command, not a whole tool.';

/**
 * True for `Bash`, or content made only of `*`, `:` and spaces (`Bash()`, `Bash(*)`, `Bash(:*)`,
 * `Bash(**)`, `Bash(*:*)`): every call of the tool would pass.
 */
function allowsWholeTool(ruleText: string): boolean {
  const text = ruleText.trim();
  const open = text.indexOf('(');
  if (open === -1 || !text.endsWith(')')) return true;
  const content = text.slice(open + 1, -1).trim();
  return /^[*:\s]*$/.test(content);
}

function basicRefusal(ruleText: string): string | null {
  if (ruleText.trim() === '') return 'The rule cannot be empty.';
  if (ruleText.includes('\0')) return 'The rule cannot contain a NUL character.';
  if (isSecretShaped(ruleText)) return 'The rule contains a secret-shaped value.';
  if (allowsWholeTool(ruleText)) return WHOLE_TOOL_REFUSAL;
  return null;
}

export function createRuleStore(deps: RuleStoreDeps): RuleStore {
  const { store, clock, checkRule } = deps;
  const db = store.db;

  return {
    refusal: async (ruleText, ctx) => {
      const basic = basicRefusal(ruleText);
      if (basic !== null) return basic;
      if (ctx.fullCommand !== undefined && isSecretShaped(ctx.fullCommand)) {
        return 'The command contains a secret-shaped value.';
      }
      return await checkRule(ruleText, ctx);
    },
    add: (projectId, ruleText) => {
      const reason = basicRefusal(ruleText);
      if (reason !== null) throw new HttpError(422, reason, 'decision');
      const existing = listRules(db, projectId).find((r) => !r.removed && r.ruleText === ruleText);
      if (existing) return existing;
      const ruleId = randomUUID();
      store.append({
        id: randomUUID(),
        type: 'rule.added',
        at: clock().toISOString(),
        projectId,
        payload: { ruleId, projectId, ruleText, version: RULE_VERSION },
      });
      const added = listRules(db, projectId).find((r) => r.id === ruleId);
      if (!added) throw new Error(`rule ${ruleId} was not stored`);
      return added;
    },
    remove: (ruleId) => {
      const row = db
        .prepare<[string], { id: string; project_id: string; removed: number }>(
          'SELECT id, project_id, removed FROM rules WHERE id = ?',
        )
        .get(ruleId);
      if (!row || row.removed !== 0) return;
      store.append({
        id: randomUUID(),
        type: 'rule.removed',
        at: clock().toISOString(),
        projectId: row.project_id,
        payload: { ruleId },
      });
    },
    listForProject: (projectId) =>
      listRules(db, projectId)
        .filter((r) => !r.removed)
        .map((r) => r.ruleText),
  };
}
