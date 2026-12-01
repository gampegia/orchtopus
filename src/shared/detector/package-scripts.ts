// Package scripts (spec 3.2, user pick 5): `npm`, `pnpm`, `yarn` and `bun` script calls read
// `package.json` in the resolved cwd with fs. The script and its `pre` and `post` scripts are
// read with the cmd.exe reader, npm's default script shell on Windows, unless the project's
// `.npmrc` sets `script-shell`. No project code runs. Workspace and folder flags fall back to
// the name match (known limit): the script's content is not read then.
import { readFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import { asClause } from './rules-schema';
import type { Finding, NormalCall, RuleDef } from './types';

export const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** Options that point the call at another package: the content is not read. */
const ELSEWHERE = new Set([
  '-w',
  '--workspace',
  '--workspaces',
  '-ws',
  '--ws',
  '--filter',
  '-F',
  '-r',
  '--recursive',
  '--prefix',
  '-C',
  '--dir',
  '--cwd',
  '-g',
  '--global',
]);
/** Options of these tools that take the next word as their value. */
const VALUE_OPTIONS = new Set([
  '-w',
  '--workspace',
  '--filter',
  '-F',
  '--prefix',
  '-C',
  '--dir',
  '--cwd',
  '--loglevel',
  '--registry',
  '--userconfig',
]);
const RUN = new Set(['run', 'run-script', 'rum', 'urn']);
const LIFECYCLE: Readonly<Record<string, string>> = {
  test: 'test',
  t: 'test',
  tst: 'test',
  start: 'start',
  stop: 'stop',
  restart: 'restart',
};
/** Commands of each tool that are not script names. */
const BUILTINS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(),
  pnpm: new Set(
    'add audit bin ci config create dedupe deploy dlx env exec fetch import init install i install-test it link ln list ls outdated pack patch patch-commit prune publish rebuild rb remove rm uninstall un root server setup store unlink update up upgrade why licenses doctor self-update'.split(
      ' ',
    ),
  ),
  yarn: new Set(
    'add audit autoclean bin cache check config constraints create dedupe dlx exec explain generate-lock-entry global help import info init install link list login logout node npm outdated owner pack patch patch-commit plugin policies publish rebuild remove search set stage tag team unlink unplug up upgrade upgrade-interactive version versions why workspace workspaces'.split(
      ' ',
    ),
  ),
  bun: new Set(
    'add audit build create exec init install i link outdated patch pm publish remove rm repl test update upgrade why x'.split(
      ' ',
    ),
  ),
};

export interface ScriptCall {
  name: string;
  /** Words passed on to the script (`npm run x -- --force`). */
  extra: string[];
  /** A workspace or folder flag: only the name is matched. */
  elsewhere: boolean;
  computed: boolean;
}

/** The script a package-manager call runs; null when it runs none. */
export function scriptCallOf(call: NormalCall): ScriptCall | null {
  if (!PACKAGE_MANAGERS.has(call.program)) return null;
  let elsewhere = false;
  let i = 0;
  const optionAt = (k: number): boolean => {
    const a = call.args[k] ?? '';
    if (call.wild[k] != null || !a.startsWith('-') || a === '--') return false;
    const name = a.split('=')[0] ?? a;
    if (ELSEWHERE.has(name)) elsewhere = true;
    return true;
  };
  const skipOptions = (): void => {
    while (i < call.args.length && optionAt(i)) {
      const a = call.args[i] ?? '';
      i += VALUE_OPTIONS.has(a) ? 2 : 1;
    }
  };
  skipOptions();
  const first = call.args[i];
  if (first === undefined) return null;
  if (call.wild[i] != null) return { name: first, extra: [], elsewhere, computed: true };
  const lower = first.toLowerCase();
  let name: string | undefined;
  if (RUN.has(lower)) {
    i++;
    skipOptions();
    name = call.args[i];
    if (name !== undefined && call.wild[i] != null) {
      return { name, extra: [], elsewhere, computed: true };
    }
  } else if (call.program !== 'bun' && lower in LIFECYCLE) {
    name = LIFECYCLE[lower];
  } else if (call.program !== 'npm' && !(BUILTINS[call.program]?.has(lower) ?? true)) {
    name = first;
  }
  if (name === undefined) return null;
  const rest = call.args.slice(i + 1);
  for (const a of rest) {
    const option = a.split('=')[0] ?? a;
    if (ELSEWHERE.has(option)) elsewhere = true;
  }
  const dashDash = rest.indexOf('--');
  const extra = dashDash === -1 ? (call.program === 'npm' ? [] : rest) : rest.slice(dashDash + 1);
  return { name, extra, elsewhere, computed: false };
}

/** The spike's name match: `npm run deploy` is `deploy` whatever the script holds. */
export function scriptNameFindings(
  call: NormalCall,
  name: string,
  rules: readonly RuleDef[],
): Finding[] {
  const out: Finding[] = [];
  for (const rule of rules) {
    rule.match.forEach((c, index) => {
      const clause = asClause(c);
      if (clause.special !== 'script-name' || clause.names === undefined) return;
      if (new RegExp(clause.names, 'i').test(name)) {
        out.push({
          ruleId: rule.id,
          clauseIndex: index,
          why: `package script "${name}" (by its name)`,
          call,
        });
      }
    });
  }
  return out;
}

export interface ScriptFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
}

const defaultFs: ScriptFs = { readFile: (path, encoding) => readFile(path, encoding) };

/** The shell npm runs scripts with: cmd.exe unless the project's `.npmrc` names another. */
async function scriptShell(dir: string, fs: ScriptFs): Promise<'cmd' | 'bash' | 'pwsh' | null> {
  let text: string;
  try {
    text = await fs.readFile(win32.join(dir, '.npmrc'), 'utf8');
  } catch {
    return 'cmd';
  }
  const line = /^\s*script-shell\s*=\s*(.*?)\s*$/im.exec(text);
  if (line === null) return 'cmd';
  const exe = (
    win32.basename((line[1] ?? '').replace(/^["']|["']$/g, '')).toLowerCase() || ''
  ).replace(/\.exe$/, '');
  if (['bash', 'sh', 'zsh', 'dash'].includes(exe)) return 'bash';
  if (['pwsh', 'powershell'].includes(exe)) return 'pwsh';
  if (exe === 'cmd') return 'cmd';
  return null;
}

export interface ScriptText {
  label: string;
  text: string;
}

export type ScriptRead =
  | { kind: 'texts'; dir: string; shell: 'cmd' | 'bash' | 'pwsh'; texts: ScriptText[] }
  | { kind: 'unknown-shell' }
  | { kind: 'not-read' };

const quote = (word: string): string => (/[\s"]/.test(word) ? `"${word}"` : word);

/** The script texts a call runs, read from `package.json` in its folder; never runs them. */
export async function readScripts(
  call: NormalCall,
  script: ScriptCall,
  fs: ScriptFs = defaultFs,
): Promise<ScriptRead> {
  if (script.elsewhere || script.computed || call.cwd.kind !== 'known') return { kind: 'not-read' };
  const dir = call.cwd.path;
  let scripts: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(win32.join(dir, 'package.json'), 'utf8'));
    const value = (parsed as { scripts?: unknown } | null)?.scripts;
    if (typeof value !== 'object' || value === null) return { kind: 'not-read' };
    scripts = value as Record<string, unknown>;
  } catch {
    return { kind: 'not-read' };
  }
  const main = scripts[script.name];
  if (typeof main !== 'string') return { kind: 'texts', dir, shell: 'cmd', texts: [] };
  const shell = await scriptShell(dir, fs);
  if (shell === null) return { kind: 'unknown-shell' };
  const texts: ScriptText[] = [];
  const pre = scripts[`pre${script.name}`];
  if (typeof pre === 'string') texts.push({ label: `pre${script.name}`, text: pre });
  const extra = script.extra.map(quote).join(' ');
  texts.push({ label: script.name, text: extra === '' ? main : `${main} ${extra}` });
  const post = scripts[`post${script.name}`];
  if (typeof post === 'string') texts.push({ label: `post${script.name}`, text: post });
  return { kind: 'texts', dir, shell, texts };
}
