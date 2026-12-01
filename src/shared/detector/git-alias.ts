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
