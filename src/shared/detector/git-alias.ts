// Git aliases (spec 3.2, user pick 5): a git subcommand git does not know reads
// `git config --get-regexp "^alias\."` through the injected DetectorGit (read-only, no project
// code runs). A plain alias becomes the git call it stands for, with the call's other words
// kept; a `!` alias is shell text and is read as Bash. Known subcommands never ask for aliases.
import { gitGlobalCount, positionals } from './triggers';
import type { NormalCall } from './types';

/** Alias chains deeper than this are `unreadable-command` (git itself refuses loops). */
export const MAX_ALIAS_DEPTH = 3;

/** Git's own commands and the common external ones: no alias lookup for these. */
export const GIT_COMMANDS: ReadonlySet<string> = new Set(
  (
    'add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr ' +
    'check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick ' +
    'citool clean clone column commit commit-graph commit-tree config count-objects ' +
    'credential describe diagnose diff diff-files diff-index diff-tree difftool fast-export ' +
    'fast-import fetch fetch-pack filter-branch filter-repo for-each-ref for-each-repo ' +
    'format-patch fsck fsmonitor--daemon gc get-tar-commit-id grep gui hash-object help ' +
    'hook http-backend index-pack init instaweb interpret-trailers log ls-files ls-remote ' +
    'ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index ' +
    'merge-tree mergetool mktag mktree multi-pack-index mv name-rev notes pack-objects ' +
    'pack-redundant pack-refs patch-id prune prune-packed pull push range-diff read-tree ' +
    'rebase reflog refs remote repack replace replay request-pull rerere reset restore ' +
    'rev-list rev-parse revert rm scalar send-email shortlog show show-branch show-index ' +
    'show-ref sparse-checkout stage stash status stripspace submodule switch symbolic-ref ' +
    'tag unpack-file unpack-objects update-index update-ref update-server-info var ' +
    'verify-commit verify-pack verify-tag version whatchanged worktree write-tree lfs flow ' +
    'credential-manager askpass'
  ).split(' '),
);

/** The subcommand word and its index in `call.args`; null when computed or missing. */
export function gitSubcommand(call: NormalCall): { index: number; name: string } | null {
  if (call.program !== 'git') return null;
  const index = gitGlobalCount(call.args);
  const name = call.args[index];
  if (name === undefined || call.wild[index] != null || name.startsWith('-')) return null;
  return { index, name: name.toLowerCase() };
}

/** True when the call's subcommand may be an alias. */
export function mayBeAlias(call: NormalCall): boolean {
  const sub = gitSubcommand(call);
  return sub !== null && !GIT_COMMANDS.has(sub.name) && positionals(call).length > 0;
}

/** Splits an alias value into words the way git does (quotes, backslash escapes). */
export function splitAliasWords(value: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < value.length)
        word = (word ?? '') + value.charAt(++i);
      else word = (word ?? '') + ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (ch === '\\' && i + 1 < value.length) {
      word = (word ?? '') + value.charAt(++i);
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? '') + ch;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

const quote = (word: string): string =>
  /[\s"'$`\\]/.test(word) ? `'${word.replace(/'/g, `'\\''`)}'` : word;

export type AliasResult =
  { kind: 'none' } | { kind: 'git'; call: NormalCall } | { kind: 'shell'; text: string };

/** What the alias of `call`'s subcommand runs. */
export function resolveAlias(call: NormalCall, aliases: Record<string, string>): AliasResult {
  const sub = gitSubcommand(call);
  if (sub === null) return { kind: 'none' };
  const entry = Object.entries(aliases).find(([name]) => name.toLowerCase() === sub.name);
  if (entry === undefined) return { kind: 'none' };
  const value = entry[1].trim();
  const restArgs = call.args.slice(sub.index + 1);
  if (value.startsWith('!')) {
    const rest = restArgs.map(quote).join(' ');
    return { kind: 'shell', text: rest === '' ? value.slice(1) : `${value.slice(1)} ${rest}` };
  }
  const words = splitAliasWords(value);
  const head = call.args.slice(0, sub.index);
  return {
    kind: 'git',
    call: {
      ...call,
      args: [...head, ...words, ...restArgs],
      wild: [
        ...call.wild.slice(0, sub.index),
        ...words.map(() => null),
        ...call.wild.slice(sub.index + 1),
      ],
      globs: [
        ...call.globs.slice(0, sub.index),
        ...words.map(() => false),
        ...call.globs.slice(sub.index + 1),
      ],
      wrappers: [...call.wrappers, `git ${sub.name}`],
    },
  };
}

/** An alias a call of the same command defines; `value` is null when it is computed. */
export interface InlineAlias {
  name: string;
  value: string | null;
}

/** `git config` options that take the next word as their value. */
const CONFIG_VALUES = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment']);
/** `git config` modes that do not set a value. */
const CONFIG_NO_SET =
  /^--(unset|unset-all|get|get-all|get-regexp|get-urlmatch|list|edit|remove-section|rename-section)$|^-[le]$/;

/**
 * `git config [--global] alias.x 'reset --hard'` and `git config set alias.x ...`: the alias
 * exists for the git calls after it in the same command (round 1).
 */
export function gitAliasDefinition(call: NormalCall): InlineAlias | null {
  if (call.program !== 'git') return null;
  const start = gitGlobalCount(call.args);
  if ((call.args[start] ?? '').toLowerCase() !== 'config') return null;
  const words: { word: string; wild: boolean }[] = [];
  for (let i = start + 1; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (call.wild[i] == null && CONFIG_VALUES.has(a)) {
      i++;
      continue;
    }
    if (call.wild[i] == null && a.startsWith('-')) {
      if (CONFIG_NO_SET.test(a)) return null;
      continue;
    }
    words.push({ word: a, wild: call.wild[i] != null });
  }
  if (words[0]?.word === 'set') words.shift();
  const [key, value] = words;
  if (key === undefined || value === undefined || key.wild) return null;
  const m = /^alias\.(.+)$/i.exec(key.word);
  if (m === null) return null;
  return { name: (m[1] ?? '').toLowerCase(), value: value.wild ? null : value.word };
}

/**
 * `gh alias set prc 'pr create'` (and `glab alias set`, M3 wave 1 C1): the alias exists for the
 * calls of the same program after it.
 */
export function ghAliasDefinition(call: NormalCall): (InlineAlias & { shell: boolean }) | null {
  if (call.program !== 'gh' && call.program !== 'glab') return null;
  const words: { word: string; wild: boolean }[] = [];
  let shell = false;
  for (let i = 0; i < call.args.length; i++) {
    const a = call.args[i] ?? '';
    if (a === '-s' || a === '--shell') shell = true;
    else if (!a.startsWith('-') || call.wild[i] != null) {
      words.push({ word: a, wild: call.wild[i] != null });
    }
  }
  if (words[0]?.word !== 'alias' || words[1]?.word !== 'set') return null;
  const [, , name, value] = words;
  if (name === undefined || value === undefined || name.wild) return null;
  const text = value.wild ? null : value.word;
  return {
    name: name.word.toLowerCase(),
    value: text === null ? null : text.replace(/^!/, ''),
    shell: shell || (text?.startsWith('!') ?? false),
  };
}

/** The call a gh alias stands for, the call's other words kept; null when it is no alias. */
export function resolveGhAlias(
  call: NormalCall,
  alias: InlineAlias & { shell: boolean; value: string },
): NormalCall | null {
  const index = call.args.findIndex((a) => !a.startsWith('-'));
  if (index === -1 || call.wild[index] != null) return null;
  if ((call.args[index] ?? '').toLowerCase() !== alias.name) return null;
  const words = splitAliasWords(alias.value);
  return {
    ...call,
    args: [...call.args.slice(0, index), ...words, ...call.args.slice(index + 1)],
    wild: [...call.wild.slice(0, index), ...words.map(() => null), ...call.wild.slice(index + 1)],
    globs: [
      ...call.globs.slice(0, index),
      ...words.map(() => false),
      ...call.globs.slice(index + 1),
    ],
    wrappers: [...call.wrappers, `${call.program} ${alias.name}`],
  };
}
