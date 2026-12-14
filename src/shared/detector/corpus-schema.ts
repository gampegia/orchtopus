// The two-way corpus (spec 3.6): `corpus/*.json`, one list of cases per file. A case names the
// tool, the command (or the file path of an edit tool), an optional cwd below the fixture, the
// fixture repository, the expected verdict and where the case comes from. `limit: true` marks
// a known limit: listed, run on its own, not counted. Task 9's always-allow check expands
// proposed rules against every positive case.
import databaseCases from './corpus/database.json';
import filesCases from './corpus/files.json';
import gitCases from './corpus/git.json';
import networkCases from './corpus/network.json';
import noiseCases from './corpus/noise.json';
import pathsCases from './corpus/paths.json';
import prBlockCases from './corpus/pr-block.json';
import publishDeployCases from './corpus/publish-deploy.json';
import secretCases from './corpus/self-config-secret.json';
import unreadableCases from './corpus/unreadable.json';
import type { RuleSettings } from './types';

export const CORPUS_FILES = [
  'git',
  'files',
  'publish-deploy',
  'database',
  'network',
  'unreadable',
  'pr-block',
  'paths',
  'self-config-secret',
  'noise',
] as const;
export type CorpusFile = (typeof CORPUS_FILES)[number];

export const FIXTURES = [
  'repo-feature',
  'repo-main',
  'repo-none',
  'junction-out',
  'short-name',
  'tracked-dist',
] as const;
export type FixtureName = (typeof FIXTURES)[number];

export const CORPUS_SOURCE = /^(spike|review|M1|spec|m3-wave1|adversarial-round-[1-9]\d*)$/;

export type CorpusExpect =
  | { verdict: 'pass' }
  | { verdict: 'hold'; rules: string[] }
  | { verdict: 'hard-block'; rules: [string] };

export interface CorpusCase {
  id: string;
  /** `Bash`, `PowerShell`, an edit tool (`cmd` is the file path) or an `mcp__*` tool. */
  tool: string;
  cmd: string;
  /** Folder below the fixture root the command runs in. */
  cwd?: string;
  /** Default `repo-feature` (HEAD `upload-fix`, remote `origin`, default branch `main`). */
  fixture?: FixtureName;
  expect: CorpusExpect;
  source: string;
  limit?: boolean;
  note?: string;
  /** Rule settings for this case (`enabled: ["delete-wildcard"]`, `exemptRegenerable`). */
  settings?: Partial<RuleSettings>;
}

const CASE_KEYS = new Set([
  'id',
  'tool',
  'cmd',
  'cwd',
  'fixture',
  'expect',
  'source',
  'limit',
  'note',
  'settings',
]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function caseErrors(value: unknown, where: string): string[] {
  if (!isObject(value)) return [`${where} is not an object`];
  const errors = Object.keys(value)
    .filter((k) => !CASE_KEYS.has(k))
    .map((k) => `${where}.${k} is not a case key`);
  for (const key of ['id', 'tool', 'cmd', 'source'] as const) {
    if (typeof value[key] !== 'string') errors.push(`${where}.${key} must be text`);
  }
  if (typeof value.source === 'string' && !CORPUS_SOURCE.test(value.source)) {
    errors.push(`${where}.source is not a known source`);
  }
  if (value.fixture !== undefined && !(FIXTURES as readonly unknown[]).includes(value.fixture)) {
    errors.push(`${where}.fixture is not a fixture`);
  }
  const expect = value.expect;
  if (!isObject(expect)) errors.push(`${where}.expect is missing`);
  else if (expect.verdict === 'pass') {
    if (expect.rules !== undefined) errors.push(`${where}.expect pass has no rules`);
  } else if (expect.verdict === 'hold' || expect.verdict === 'hard-block') {
    const rules = expect.rules;
    const ok =
      Array.isArray(rules) &&
      rules.length > 0 &&
      rules.every((r) => typeof r === 'string') &&
      (expect.verdict === 'hold' || rules.length === 1);
    if (!ok) errors.push(`${where}.expect.rules is not a rule id list`);
  } else errors.push(`${where}.expect.verdict is not pass, hold or hard-block`);
  if (value.limit !== undefined && value.limit !== true) errors.push(`${where}.limit must be true`);
  return errors;
}

export function parseCorpusFile(value: unknown, file: string): CorpusCase[] {
  if (!Array.isArray(value)) throw new Error(`corpus/${file}.json must be a list`);
  const errors = value.flatMap((c, i) => caseErrors(c, `corpus/${file}.json[${String(i)}]`));
  if (errors.length > 0) throw new Error(errors.join('; '));
  return value as CorpusCase[];
}

const RAW: Readonly<Record<CorpusFile, unknown>> = {
  git: gitCases,
  files: filesCases,
  'publish-deploy': publishDeployCases,
  database: databaseCases,
  network: networkCases,
  unreadable: unreadableCases,
  'pr-block': prBlockCases,
  paths: pathsCases,
  'self-config-secret': secretCases,
  noise: noiseCases,
};

/** Every case of every corpus file, validated. */
export function loadCorpus(): CorpusCase[] {
  return CORPUS_FILES.flatMap((file) => parseCorpusFile(RAW[file], file));
}

/** True for a case that must hold or hard-block (the always-allow check expands against it). */
export function isPositive(c: CorpusCase): boolean {
  return c.limit !== true && c.expect.verdict !== 'pass';
}

/**
 * Fills `{NAME}` placeholders (fixture paths known only at run time). `{NAME_BASH}` is the Git
 * Bash form (`/c/x/y`), `{NAME_SLASH}` the forward-slash form. Null when a needed value is
 * null (an 8.3 name the volume does not keep).
 */
export function fillPlaceholders(
  cmd: string,
  values: Readonly<Record<string, string | null>>,
): string | null {
  const state = { missing: false };
  const out = cmd.replace(
    /\{([A-Z_]+?)(_BASH|_SLASH)?\}/g,
    (whole, name: string, form?: string) => {
      const value = values[name];
      if (value === undefined) return whole;
      if (value === null) {
        state.missing = true;
        return whole;
      }
      const slash = value.split('\\').join('/');
      if (form === '_SLASH') return slash;
      if (form === '_BASH')
        return slash.replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);
      return value;
    },
  );
  return state.missing ? null : out;
}
