// Project rules (spec 3.2). A project's `danger-rules.json` (in the Orchtopus data folder) may
// add rules, switch an off rule on, or turn the regenerable exemption off:
//   { "rules": [RuleDef...], "enable": ["delete-wildcard"], "exemptRegenerable": false }
// The loader refuses, and returns for the log and the UI, any entry that would remove a hold:
// a rule that reuses a shipped id (an `unless`, a switch-off, a kind change or a plain
// duplicate), a disable list, an allow-list or regenerable-list entry, any unknown key. Shipped
// rules are switched off only by the user's setting (`RuleSettings.disabled`). The hook helper
// never reads `<data>`: it builds the same set with `activeRules` from the copy the app writes.
import { readFile } from 'node:fs/promises';
import { sha256Hex } from '../hash';
import { asClause, ruleErrors } from './rules-schema';
import type { ActiveRules, RuleDef, RuleFile, RuleSettings } from './types';

export interface Refusal {
  entry: string;
  reason: string;
}

/** The active rule set: shipped rules by default or user setting, then the project's own. */
export function activeRules(input: {
  shipped: RuleFile;
  projectRules: readonly RuleDef[];
  settings: RuleSettings;
}): ActiveRules {
  const { shipped, projectRules, settings } = input;
  const on = (rule: RuleDef): boolean =>
    settings.enabled.includes(rule.id) || (rule.default && !settings.disabled.includes(rule.id));
  const shippedIds = new Set(shipped.rules.map((r) => r.id));
  const own = projectRules.filter((r) => !shippedIds.has(r.id) && on(r));
  const rules = [...shipped.rules.filter(on), ...own];
  const rulesVersion =
    own.length === 0
      ? shipped.rulesVersion
      : `${shipped.rulesVersion}+project.${sha256Hex(JSON.stringify(own)).slice(0, 12)}`;
  return {
    rulesVersion,
    rules,
    file: shipped,
    settings: {
      disabled: [...settings.disabled],
      enabled: [...settings.enabled],
      exemptRegenerable: settings.exemptRegenerable,
    },
  };
}

/** The accepted project rules of an active set (what the app copies into context.json). */
export function projectRulesOf(active: ActiveRules): RuleDef[] {
  const shippedIds = new Set(active.file.rules.map((r) => r.id));
  return active.rules.filter((r) => !shippedIds.has(r.id));
}

const KNOWN_KEYS = new Set(['rules', 'enable', 'exemptRegenerable']);

function hasUnless(rule: Record<string, unknown>): boolean {
  const match = Array.isArray(rule.match) ? rule.match : [];
  return match.some((c) => typeof c === 'object' && c !== null && 'unless' in c);
}

/** Why a project rule that reuses a shipped id is refused. */
function shippedIdReason(rule: Record<string, unknown>, shipped: RuleDef): string {
  if (hasUnless(rule)) return `an unless on the shipped rule ${shipped.id} would remove a hold`;
  if (rule.default === false)
    return `switching off the shipped rule ${shipped.id} is a user setting`;
  if (rule.kind !== shipped.kind) return `changing the kind of the shipped rule ${shipped.id}`;
  return `the id ${shipped.id} belongs to a shipped rule`;
}

interface Parsed {
  rules: RuleDef[];
  enable: string[];
  exemptOff: boolean;
  refused: Refusal[];
}

function parseProjectFile(value: unknown, shipped: RuleFile): Parsed {
  const out: Parsed = { rules: [], enable: [], exemptOff: false, refused: [] };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    out.refused.push({ entry: '(file)', reason: 'the file must hold one JSON object' });
    return out;
  }
  const file = value as Record<string, unknown>;
  const byId = new Map(shipped.rules.map((r) => [r.id, r]));
  for (const key of Object.keys(file)) {
    if (KNOWN_KEYS.has(key)) continue;
    const reason =
      key === 'regenerableFolders'
        ? 'the regenerable folder list cannot be extended'
        : key === 'shellInitAllow'
          ? 'the shell-init allow list grows only with Orchtopus releases'
          : key === 'disable'
            ? 'switching off shipped rules is a user setting'
            : `${key} is not a project rule setting`;
    out.refused.push({ entry: key, reason });
  }

  const rules = file.rules;
  if (rules !== undefined && !Array.isArray(rules)) {
    out.refused.push({ entry: 'rules', reason: 'rules must be a list' });
  } else if (Array.isArray(rules)) {
    const seen = new Set<string>();
    rules.forEach((rule: unknown, i) => {
      const record = (typeof rule === 'object' && rule !== null ? rule : {}) as Record<
        string,
        unknown
      >;
      const id = typeof record.id === 'string' ? record.id : '?';
      const entry = `rules[${String(i)}] (${id})`;
      const shippedRule = byId.get(id);
      if (shippedRule !== undefined) {
        out.refused.push({ entry, reason: shippedIdReason(record, shippedRule) });
        return;
      }
      const errors = ruleErrors(rule, entry);
      if (errors.length > 0) {
        out.refused.push({ entry, reason: errors.join('; ') });
        return;
      }
      if (seen.has(id)) {
        out.refused.push({ entry, reason: `the id ${id} is used twice` });
        return;
      }
      const special = (rule as RuleDef).match.find((c) => asClause(c).special !== undefined);
      if (special !== undefined) {
        out.refused.push({ entry, reason: 'project rules match words, not named checks' });
        return;
      }
      seen.add(id);
      out.rules.push(rule as RuleDef);
    });
  }

  const enable = file.enable;
  if (enable !== undefined && !Array.isArray(enable)) {
    out.refused.push({ entry: 'enable', reason: 'enable must be a list of rule ids' });
  } else if (Array.isArray(enable)) {
    enable.forEach((id: unknown, i) => {
      const entry = `enable[${String(i)}]`;
      if (typeof id !== 'string' || !byId.has(id)) {
        out.refused.push({ entry, reason: 'enable names a shipped rule id' });
      } else out.enable.push(id);
    });
  }

  const exempt = file.exemptRegenerable;
  if (exempt === false) out.exemptOff = true;
  else if (exempt !== undefined && exempt !== true) {
    out.refused.push({ entry: 'exemptRegenerable', reason: 'exemptRegenerable must be false' });
  }
  return out;
}

/**
 * Reads and checks the project rule file, then builds the active set. A missing file is no
 * project rules; a file that is not JSON is refused whole, with one refusal naming it.
 */
export async function loadRules(input: {
  shipped: RuleFile;
  projectFile: string | null;
  settings: RuleSettings;
}): Promise<{ rules: ActiveRules; refused: Refusal[] }> {
  const shippedOnly = (refused: Refusal[]) => ({
    rules: activeRules({ shipped: input.shipped, projectRules: [], settings: input.settings }),
    refused,
  });
  if (input.projectFile === null) return shippedOnly([]);
  let text: string;
  try {
    text = await readFile(input.projectFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return shippedOnly([]);
    return shippedOnly([{ entry: input.projectFile, reason: 'the file could not be read' }]);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return shippedOnly([{ entry: input.projectFile, reason: `not valid JSON: ${message}` }]);
  }
  const parsed = parseProjectFile(value, input.shipped);
  const settings: RuleSettings = {
    disabled: [...input.settings.disabled],
    enabled: [...new Set([...input.settings.enabled, ...parsed.enable])],
    exemptRegenerable: input.settings.exemptRegenerable && !parsed.exemptOff,
  };
  return {
    rules: activeRules({ shipped: input.shipped, projectRules: parsed.rules, settings }),
    refused: parsed.refused,
  };
}
