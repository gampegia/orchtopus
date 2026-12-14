// The deny rules of the generated --settings (spec 2.5, the one list; 5.1 and 5.2 point here).
// M1's four rules come first, then the table of spec 2.5 in its order.
//
// Path forms (https://code.claude.com/docs/en/permissions, Read and Edit rules, read
// 2026-12-01): `~/path` is relative to the home folder, `//path` is absolute, and Windows paths
// are matched in POSIX form, `C:\Users\demo` as `/c/Users/demo`. The home-relative form is used
// where the folder is under the home, as M1 check T5 showed it stops the Read tool and `cat`.
// Documented gaps: `Write(path)` is not applied (so these are Edit rules), and Edit rules do not
// stop shell writes; section 3 (`self-config`, `secret-read`) holds those.
//
// A folder that a rule cannot name exactly is refused, never written loosely: a UNC path has no
// drive form, glob characters would widen or break the pattern, and a leading `!` could read as
// a negation.
import type { DataPaths } from '../data-folder';

export interface DenyRulesInput {
  paths: Pick<DataPaths, 'stateRoot' | 'secretDir' | 'root' | 'tokenFile'>;
  /** The user's home folder. */
  home: string;
  /** Claude Code's user config folder (`CLAUDE_CONFIG_DIR`, default `~/.claude`). */
  claudeConfigDir: string;
  /** M1's fourth rule, the user's SSH key folder (check T5). */
  denyHomeSsh: string;
}

/** M1 section 5: the project's own secret files. */
const M1_PROJECT_DENY = ['Read(./.env)', 'Read(./.env.*)', 'Read(./secrets/**)'];

/** `\` separators, no trailing separator. */
function normalise(path: string): string {
  return path.replaceAll('/', '\\').replace(/\\+$/, '');
}

/**
 * Throws when a folder cannot be written into a permission rule exactly. Only the part that
 * lands in the rule is checked (below the home for the `~/` form), so a home folder whose name
 * holds one of these characters does not refuse every session.
 */
function checkRuleFolder(kind: string, path: string, home: string): void {
  const rule = permissionPath(path, home);
  const body = rule.startsWith('~/') ? rule.slice(2) : rule.replace(/^\/+/, '');
  const reason = normalise(path).startsWith('\\\\')
    ? 'it is a network (UNC) path'
    : /[[\]{}*?()]/.test(body)
      ? 'it contains one of [ ] { } * ? ( )'
      : body.split('/').some((segment) => segment.startsWith('!'))
        ? 'a folder name starts with !'
        : null;
  if (reason !== null) {
    throw new Error(
      `The ${kind} ${path} cannot be written into a permission rule: ${reason}. ` +
        'Move it to a local drive path without these characters.',
    );
  }
}

/** A Windows path in the rule form: `~/rel` under the home, else `//<drive>/rest`. */
export function permissionPath(path: string, home: string): string {
  const full = normalise(path);
  const base = normalise(home);
  if (base !== '' && full.toLowerCase().startsWith(`${base.toLowerCase()}\\`)) {
    return `~/${full.slice(base.length + 1).replaceAll('\\', '/')}`;
  }
  const posix = full.replaceAll('\\', '/');
  const drive = /^([A-Za-z]):\/(.*)$/.exec(posix);
  if (drive) return `//${(drive[1] ?? '').toLowerCase()}/${drive[2] ?? ''}`;
  return `/${posix}`;
}

export function denyRules(input: DenyRulesInput): string[] {
  const { paths } = input;
  checkRuleFolder('state folder', paths.stateRoot, input.home);
  checkRuleFolder('data folder', paths.root, input.home);
  checkRuleFolder('Claude Code config folder', input.claudeConfigDir, input.home);
  const at = (path: string): string => permissionPath(path, input.home);
  const config = at(input.claudeConfigDir);
  const rules = [
    ...M1_PROJECT_DENY,
    input.denyHomeSsh,
    `Read(${at(paths.secretDir)}/**)`,
    `Read(${at(paths.tokenFile)})`,
    `Edit(${at(paths.stateRoot)}/**)`,
    `Edit(${at(paths.root)}/**)`,
    'Edit(~/.claude/settings*.json)',
    'Edit(~/.claude/dev-mods/**)',
    // The same two for a moved config folder (CLAUDE_CONFIG_DIR); equal ones drop out below.
    `Edit(${config}/settings*.json)`,
    `Edit(${config}/dev-mods/**)`,
  ];
  // The data and state folder are the same by default: one Edit rule, not two.
  return [...new Set(rules)];
}
