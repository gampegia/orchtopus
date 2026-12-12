// The PR block (spec 3.2, rule `pr-block`): finds `gh pr create`, `gh pr merge`, `glab mr create`
// and `glab mr merge` in a shell command line, and the `mcp__*` tools that create or merge a
// pull request or merge request, so the PreToolUse hook can deny them locally.
//
// Since M2 the command line is read by the detector's readers (Bash through unbash, PowerShell
// through tree-sitter, nested `bash -c`, `cmd /c`, `pwsh -Command`, wrappers, substitutions).
// It errs toward blocking: a command nested deeper than the readers go is `too-deep`, and text
// the readers cannot read (a computed program or text, a parse error, hidden characters, no
// PowerShell parser) is `unreadable`. `gh api`, `curl` to a provider and push options are M3.
import rulesJson from './detector/rules.json';
import { DEFAULT_READER_SETTINGS, readCommand, type UnreadableCode } from './detector/read';
import type { NormalCall, ParserHost } from './detector/types';

/** `too-deep`: nested deeper than the readers go; `unreadable`: text the readers cannot read. */
export type PrCommandKind =
  'gh-pr-create' | 'gh-pr-merge' | 'glab-mr-create' | 'glab-mr-merge' | 'too-deep' | 'unreadable';

export const PR_BLOCK_REASON =
  'Orchtopus does not let sessions create or merge pull requests or merge requests. Commit and push your branch instead; Orchtopus opens the pull request after the user releases the work.';

/** gh and glab options that take a separate value. */
const VALUE_FLAGS = new Set(['-r', '--repo', '--hostname']);

const TOOLS: Readonly<
  Record<string, { group: string; create: PrCommandKind; merge: PrCommandKind }>
> = {
  gh: { group: 'pr', create: 'gh-pr-create', merge: 'gh-pr-merge' },
  glab: { group: 'mr', create: 'glab-mr-create', merge: 'glab-mr-merge' },
};

/**
 * The PR kind of one call: a create or merge, `unreadable` when a computed word stands where
 * the group or action would be, null otherwise.
 */
export function prCommandKind(call: NormalCall): PrCommandKind | null {
  const tool = TOOLS[call.program];
  if (tool === undefined) return null;
  const found: { word: string; wild: boolean }[] = [];
  for (let i = 0; i < call.args.length && found.length < 2; i++) {
    const arg = call.args[i] ?? '';
    const wild = call.wild[i] ?? null;
    if (wild === 'any') return 'unreadable';
    if (wild === null && arg.startsWith('-')) {
      if (VALUE_FLAGS.has(arg.toLowerCase())) i++;
      continue;
    }
    found.push({ word: arg.toLowerCase(), wild: wild !== null });
  }
  const [group, action] = found;
  if (group === undefined) return null;
  if (group.wild) return 'unreadable';
  if (group.word !== tool.group || action === undefined) return null;
  if (action.wild) return 'unreadable';
  if (action.word === 'create' || action.word === 'new') return tool.create;
  // `glab mr accept` is an alias of `glab mr merge`.
  if (action.word === 'merge' || (call.program === 'glab' && action.word === 'accept')) {
    return tool.merge;
  }
  return null;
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
  const read = await readCommand({
    text: command,
    shell: tool === 'PowerShell' ? 'pwsh' : 'bash',
    cwd: 'C:\\',
    deps: {
      parsers: parsers ?? NO_PARSER,
      settings: DEFAULT_READER_SETTINGS,
      home: '',
      shellInitAllow: rulesJson.shellInitAllow.forms,
    },
  });
  let unreadable = false;
  for (const call of read.calls) {
    const kind = prCommandKind(call);
    if (kind === 'unreadable') unreadable = true;
    else if (kind !== null) return { kind };
  }
  if (read.unreadable.some((u) => u.code === 'too-deep')) return { kind: 'too-deep' };
  if (unreadable || read.unreadable.some((u) => !READABLE_CODES.has(u.code))) {
    return { kind: 'unreadable' };
  }
  return null;
}
