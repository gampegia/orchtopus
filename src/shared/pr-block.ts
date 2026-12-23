// The PR block (spec 3.2, rule `pr-block`): finds `gh pr create`, `gh pr merge`, `glab mr create`
// and `glab mr merge` in a shell command line, and the `mcp__*` tools that create or merge a
// pull request or merge request, so the PreToolUse hook can deny them locally.
//
// Since M2 the command line is read by the detector's readers (Bash through unbash, PowerShell
// through tree-sitter, nested `bash -c`, `cmd /c`, `pwsh -Command`, wrappers, substitutions).
// It errs toward blocking: a command nested deeper than the readers go is `too-deep`, and text
// the readers cannot read (a computed program or text, a parse error, hidden characters, no
// PowerShell parser) is `unreadable`. Since M3 wave 1 (spec C1) the word-level check in
// src/shared/pr-api.ts also reads provider API calls (`gh api`, `glab api`, `hub api`, `curl`,
// `wget`, `Invoke-RestMethod`, `Invoke-WebRequest`), `hub`, GitLab push options and `gh`/`glab
// alias set`; the guard's lexer shares that code.
import rulesJson from './detector/rules.json';
import {
  DEFAULT_READER_SETTINGS,
  readCommand,
  type UnreadableCode,
  type UnreadableReason,
} from './detector/read';
import type { NormalCall, ParserHost, ReaderDeps } from './detector/types';
import { apiWordsKind, prWordsKind, setsFetcherConfig, type PrKind } from './pr-api';

export { normaliseApiPath, PR_API_PATHS, setsFetcherConfig } from './pr-api';

/**
 * Fix round 1 (security N4): a text the reader could not parse (tree-sitter-powershell refuses
 * `gh api graphql -f query='mutation{...}'`, which PowerShell runs) is read once more as Bash,
 * for the PR check only. A create or merge found that way is blocked, as the guard's lexer
 * blocks it; anything else keeps the hold the parse error gives.
 */
export async function parseErrorPrKind(
  reasons: readonly UnreadableReason[],
  cwd: string,
  deps: ReaderDeps,
): Promise<PrKind | null> {
  for (const reason of reasons) {
    if (reason.code !== 'parse-error') continue;
    const again = await readCommand({ text: reason.text, shell: 'bash', cwd, deps });
    for (const call of again.calls) {
      const kind = prCommandKind(call);
      if (kind !== null && kind !== 'unreadable' && kind !== 'too-deep') return kind;
    }
  }
  return null;
}

/** `too-deep`: nested deeper than the readers go; `unreadable`: text the readers cannot read. */
export type PrCommandKind = PrKind | 'too-deep' | 'unreadable';

export const PR_BLOCK_REASON =
  'Orchtopus does not let sessions create or merge pull requests or merge requests. Commit and push your branch instead; Orchtopus opens the pull request after the user releases the work.';

/** The versioned GraphQL mutation list of rules.json. */
const MUTATIONS: readonly string[] = rulesJson.prApiMutations.names;

/**
 * The PR kind of one call: a create, merge or auto-merge, `unreadable` when a computed word, a
 * file or stdin stands where the decision needs text, null otherwise. `configSet`: the command
 * sets where curl or wget finds its config file, which the call itself does not show.
 */
export function prCommandKind(
  call: NormalCall,
  mutations: readonly string[] = MUTATIONS,
  configSet = false,
): PrCommandKind | null {
  return asWritten(call, (program) =>
    prWordsKind(program, call.args, call.wild, mutations, configSet),
  );
}

/** The program word a call's text starts with: no folder, quotes or extension, lower case. */
const FIRST_PROGRAM = /^\s*(?:&\s*)?["']?(?:[^\s"']*[\\/])?(curl|wget)(?:\.exe)?["']?(?:\s|$)/i;

/** A PR kind outranks `unreadable`, which outranks null. */
function severest(a: PrCommandKind | null, b: PrCommandKind | null): PrCommandKind | null {
  if (a !== null && a !== 'unreadable') return a;
  if (b !== null && b !== 'unreadable') return b;
  return a ?? b;
}

/**
 * The PowerShell reader names `curl`, `curl.exe`, `wget` and `wget.exe` `invoke-webrequest`, the
 * Windows PowerShell 5.1 alias; PowerShell 7 and the `.exe` forms run the real program. A call
 * written with one of those names is read both ways and the stricter answer counts (C1).
 */
function asWritten(
  call: NormalCall,
  kind: (program: string) => PrCommandKind | null,
): PrCommandKind | null {
  const own = kind(call.program);
  if (call.program !== 'invoke-webrequest') return own;
  const written = FIRST_PROGRAM.exec(call.text)?.[1]?.toLowerCase();
  return written === undefined ? own : severest(own, kind(written));
}

/**
 * The PR kind of a provider API call (`gh api`, `glab api`, `hub api`, `curl`, `wget`,
 * `Invoke-RestMethod`/`irm`, `Invoke-WebRequest`/`iwr`): the write call's path or GraphQL
 * mutation decides; a computed or file- or stdin-sourced URL, endpoint, method or query of a
 * write call is `unreadable`. Null for a read and for any other call.
 */
export function prApiKind(
  call: NormalCall,
  mutations: readonly string[],
): PrCommandKind | 'unreadable' | null {
  const words = call.args.map((text, i) => ({ text, wild: call.wild[i] ?? null }));
  return asWritten(call, (program) => apiWordsKind(program, words, mutations));
}

/** `mcp__*__create_pull_request`: `*` stands for one tool-name part without `__`. */
function toolPattern(pattern: string): RegExp {
  const parts = pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('(?:(?!__).)+')}$`);
}

/** True when an MCP tool name creates or merges a PR or MR (the names in rules.json). */
export function matchesPrTool(
  tool: string,
  names: readonly string[] = rulesJson.prToolNames,
): boolean {
  return names.some((name) => toolPattern(name).test(tool));
}

const NO_PARSER: ParserHost = {
  loadPowerShell: () => Promise.reject(new Error('no PowerShell parser in this host')),
};

/** Reader codes that do not hide a program: the best-guess inner call is still read. */
const READABLE_CODES = new Set<UnreadableCode>(['unknown-option']);

/**
 * Async because the M2 readers are. Without `parsers` PowerShell text cannot be read and is
 * `unreadable` (blocked); the helper passes them from the wasm files installed beside it.
 */
export async function detectPrCommand(
  command: string,
  tool: 'Bash' | 'PowerShell' = 'Bash',
  parsers?: ParserHost,
): Promise<{ kind: PrCommandKind } | null> {
  if (typeof command !== 'string') throw new TypeError('the command must be text');
  const deps: ReaderDeps = {
    parsers: parsers ?? NO_PARSER,
    settings: DEFAULT_READER_SETTINGS,
    home: '',
    shellInitAllow: rulesJson.shellInitAllow.forms,
  };
  const read = await readCommand({
    text: command,
    shell: tool === 'PowerShell' ? 'pwsh' : 'bash',
    cwd: 'C:\\',
    deps,
  });
  let unreadable = false;
  const configSet = setsFetcherConfig(command);
  for (const call of read.calls) {
    const kind = prCommandKind(call, MUTATIONS, configSet);
    if (kind === 'unreadable') unreadable = true;
    else if (kind !== null) return { kind };
  }
  const asBash = await parseErrorPrKind(read.unreadable, 'C:\\', deps);
  if (asBash !== null) return { kind: asBash };
  if (read.unreadable.some((u) => u.code === 'too-deep')) return { kind: 'too-deep' };
  if (unreadable || read.unreadable.some((u) => !READABLE_CODES.has(u.code))) {
    return { kind: 'unreadable' };
  }
  return null;
}
