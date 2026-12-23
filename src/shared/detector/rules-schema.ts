// The shape of rules.json (spec 3.1, 3.2): rules in the spike's clause format plus named
// `special` checks. The shipped file is validated once at load; project rule files reuse the
// rule check (project-rules.ts).
import rulesJson from './rules.json';
import type { RuleDef, RuleFile } from './types';

/** Trigger names and the value each takes. */
const TRIGGERS: Readonly<Record<string, 'strings' | 'string' | 'true'>> = {
  flag: 'strings',
  psFlag: 'strings',
  flagPrefix: 'strings',
  arg: 'strings',
  argPrefix: 'strings',
  argRegex: 'string',
  firstArg: 'strings',
  firstArgPrefix: 'strings',
  afterDashDash: 'true',
  anyArg: 'true',
  fromPipe: 'true',
  onlyStaged: 'true',
  findExec: 'strings',
  xargsRuns: 'strings',
  globArg: 'true',
};

/** Named checks in the engine and the analysis steps. */
export const SPECIALS = [
  'unreadable',
  'sql-text',
  'network-exec',
  'dotnet-delete',
  'shadow-copy',
  'wmi-power',
  'script-name',
  'protected-branch',
  'pr-command',
  'pr-tool',
  'self-config-shell',
  'self-config-edit',
  'secret-path',
] as const;
export type SpecialName = (typeof SPECIALS)[number];

export type Trigger = Partial<{
  flag: string[];
  psFlag: string[];
  flagPrefix: string[];
  arg: string[];
  argPrefix: string[];
  argRegex: string;
  /** The first positional word after the sub-command is one of these (round 3). */
  firstArg: string[];
  firstArgPrefix: string[];
  afterDashDash: true;
  anyArg: true;
  fromPipe: true;
  onlyStaged: true;
  findExec: string[];
  xargsRuns: string[];
  globArg: true;
}>;

/** A clause after validation. `special` clauses have no program. */
export interface ClauseSpec {
  program?: string[];
  sub?: string[];
  when?: Trigger[];
  also?: Trigger[];
  unless?: Trigger[];
  special?: SpecialName;
  /** `script-name`: a regular expression over the package script name. */
  names?: string;
}

const CLAUSE_KEYS = new Set(['program', 'sub', 'when', 'also', 'unless', 'special', 'names']);
const RULE_KEYS = new Set(['id', 'kind', 'default', 'title', 'plain', 'nextStep', 'match']);
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s !== '');

function regexError(source: unknown, path: string): string | null {
  if (typeof source !== 'string' || source === '') return `${path} must be a regular expression`;
  try {
    new RegExp(source, 'i');
    return null;
  } catch {
    return `${path} is not a valid regular expression`;
  }
}

function triggerErrors(value: unknown, path: string): string[] {
  if (!isObject(value)) return [`${path} must be an object`];
  const keys = Object.keys(value);
  if (keys.length !== 1) return [`${path} must have exactly one trigger`];
  const key = keys[0] ?? '';
  const kind = TRIGGERS[key];
  if (kind === undefined) return [`${path}.${key} is not a trigger`];
  const v = value[key];
  if (kind === 'strings' && !isStrings(v)) return [`${path}.${key} must be a list of words`];
  if (kind === 'true' && v !== true) return [`${path}.${key} must be true`];
  if (kind === 'string') {
    const error = regexError(v, `${path}.${key}`);
    if (error !== null) return [error];
  }
  return [];
}

function triggerListErrors(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0) return [`${path} must be a non-empty list`];
  return value.flatMap((t, i) => triggerErrors(t, `${path}[${String(i)}]`));
}

export function clauseErrors(value: unknown, path: string): string[] {
  if (!isObject(value)) return [`${path} must be an object`];
  const errors = Object.keys(value)
    .filter((k) => !CLAUSE_KEYS.has(k))
    .map((k) => `${path}.${k} is not a clause key`);
  if (value.special !== undefined) {
    if (!(SPECIALS as readonly unknown[]).includes(value.special)) {
      errors.push(`${path}.special names no known check`);
    }
    if (value.special === 'script-name') {
      const error = regexError(value.names, `${path}.names`);
      if (error !== null) errors.push(error);
    }
    if (value.program !== undefined || value.sub !== undefined) {
      errors.push(`${path} with special has no program or sub`);
    }
    return errors;
  }
  if (!isStrings(value.program)) errors.push(`${path}.program must be a list of program names`);
  if (value.sub !== undefined && !isStrings(value.sub)) {
    errors.push(`${path}.sub must be a list of words`);
  }
  errors.push(...triggerListErrors(value.when, `${path}.when`));
  errors.push(...triggerListErrors(value.also, `${path}.also`));
  errors.push(...triggerListErrors(value.unless, `${path}.unless`));
  return errors;
}

/** Every problem of one rule definition; empty when it is valid. */
export function ruleErrors(value: unknown, path: string): string[] {
  if (!isObject(value)) return [`${path} must be an object`];
  const errors = Object.keys(value)
    .filter((k) => !RULE_KEYS.has(k))
    .map((k) => `${path}.${k} is not a rule key`);
  if (typeof value.id !== 'string' || !ID.test(value.id)) errors.push(`${path}.id is not an id`);
  if (value.kind !== 'hold' && value.kind !== 'hard-block') {
    errors.push(`${path}.kind must be hold or hard-block`);
  }
  if (typeof value.default !== 'boolean') errors.push(`${path}.default must be true or false`);
  for (const key of ['title', 'plain'] as const) {
    const text = value[key];
    if (typeof text !== 'string' || text.trim() === '') errors.push(`${path}.${key} is empty`);
  }
  if (value.nextStep !== undefined && typeof value.nextStep !== 'string') {
    errors.push(`${path}.nextStep must be text`);
  }
  if (
    value.kind === 'hard-block' &&
    (typeof value.nextStep !== 'string' || value.nextStep === '')
  ) {
    errors.push(`${path} is a hard block without a nextStep`);
  }
  if (!Array.isArray(value.match) || value.match.length === 0) {
    errors.push(`${path}.match must be a non-empty list`);
  } else {
    value.match.forEach((c, i) => errors.push(...clauseErrors(c, `${path}.match[${String(i)}]`)));
  }
  return errors;
}

/** Validates rules.json; throws one error listing every problem. */
export function parseRuleFile(value: unknown): RuleFile {
  const errors: string[] = [];
  if (!isObject(value)) throw new Error('rules file must be an object');
  if (typeof value.rulesVersion !== 'string' || value.rulesVersion === '') {
    errors.push('rulesVersion is missing');
  }
  const rules = Array.isArray(value.rules) ? value.rules : [];
  if (rules.length === 0) errors.push('rules must be a non-empty list');
  rules.forEach((r, i) => errors.push(...ruleErrors(r, `rules[${String(i)}]`)));
  const ids = rules.map((r) => (isObject(r) ? r.id : null));
  if (new Set(ids).size !== ids.length) errors.push('rule ids must be unique');
  if (!isStrings(value.regenerableFolders)) errors.push('regenerableFolders must be words');
  const allow = value.shellInitAllow;
  if (!isObject(allow) || allow.version !== 1 || !isStrings(allow.forms)) {
    errors.push('shellInitAllow must be { version: 1, forms }');
  }
  if (!isStrings(value.prToolNames)) errors.push('prToolNames must be tool name patterns');
  const mutations = value.prApiMutations;
  if (
    !isObject(mutations) ||
    mutations.version !== 1 ||
    !isStrings(mutations.names) ||
    !mutations.names.every((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))
  ) {
    errors.push('prApiMutations must be { version: 1, names } with GraphQL field names');
  }
  const reasons = value.reasons;
  if (
    !isObject(reasons) ||
    typeof reasons.protectedBranch !== 'string' ||
    typeof reasons.pr !== 'string' ||
    !isObject(reasons.perRule) ||
    !Object.values(reasons.perRule).every((t) => typeof t === 'string')
  ) {
    errors.push('reasons must hold protectedBranch, pr and perRule texts');
  }
  if (errors.length > 0) throw new Error(`rules file is not valid: ${errors.join('; ')}`);
  return value as unknown as RuleFile;
}

/** The clause in its validated shape. */
export function asClause(clause: RuleDef['match'][number]): ClauseSpec {
  return clause;
}

/** rules.json, validated once. */
export const SHIPPED_RULES: RuleFile = parseRuleFile(rulesJson);
