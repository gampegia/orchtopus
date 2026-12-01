// The deny rules of the generated --settings (spec 2.5, the one list; 5.1 and 5.2 point here).
// M1's four rules come first, then the table of spec 2.5 in its order.
//
// Path forms (https://code.claude.com/docs/en/permissions, Read and Edit rules, read
// 2026-12-01): `~/path` is relative to the home folder, `//path` is absolute, and Windows paths
// are matched in POSIX form, `C:\Users\demo` as `/c/Users/demo`. The home-relative form is used
// where the folder is under the home, as M1 check T5 showed it stops the Read tool and `cat`.
// Documented gaps: `Write(path)` is not applied (so these are Edit rules), and Edit rules do not
// stop shell writes; section 3 (`self-config`, `secret-read`) holds those.
import type { DataPaths } from '../data-folder';

export interface DenyRulesInput {
  paths: Pick<DataPaths, 'stateRoot' | 'secretDir' | 'root' | 'tokenFile'>;
  /** The user's home folder. */
  home: string;
  /** M1's fourth rule, the user's SSH key folder (check T5). */
  denyHomeSsh: string;
}

/** M1 section 5: the project's own secret files. */
const M1_PROJECT_DENY = ['Read(./.env)', 'Read(./.env.*)', 'Read(./secrets/**)'];

function trimSeparators(path: string): string {
  return path.replace(/[\\/]+$/, '');
}

/** A Windows path in the rule form: `~/rel` under the home, else `//<drive>/rest`. */
export function permissionPath(path: string, home: string): string {
  const full = trimSeparators(path);
  const base = trimSeparators(home);
  if (base !== '' && full.toLowerCase().startsWith(`${base.toLowerCase()}\\`)) {
    return `~/${full.slice(base.length + 1).replaceAll('\\', '/')}`;
  }
  const posix = full.replaceAll('\\', '/');
  const drive = /^([A-Za-z]):\/(.*)$/.exec(posix);
  if (drive) return `//${(drive[1] ?? '').toLowerCase()}/${drive[2] ?? ''}`;
  return `/${posix}`;
}

export function denyRules(input: DenyRulesInput): string[] {
  const at = (path: string): string => permissionPath(path, input.home);
  const rules = [
    ...M1_PROJECT_DENY,
    input.denyHomeSsh,
    `Read(${at(input.paths.secretDir)}/**)`,
    `Read(${at(input.paths.tokenFile)})`,
    `Edit(${at(input.paths.stateRoot)}/**)`,
    `Edit(${at(input.paths.root)}/**)`,
    'Edit(~/.claude/settings*.json)',
    'Edit(~/.claude/dev-mods/**)',
  ];
  // The data and state folder are the same by default: one Edit rule, not two.
  return [...new Set(rules)];
}
