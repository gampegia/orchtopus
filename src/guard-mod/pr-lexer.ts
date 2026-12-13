// The guard's fast local PR check: finds `gh pr create`, `gh pr merge`, `glab mr create` and
// `glab mr merge` in a shell command line without the app. The full reader-based check runs in
// the app's classify and in the helper's PreToolUse `check` (second line).
//
// This is the M1 lexer of src/shared/pr-block.ts, kept here because the guard bundle may hold no
// Node module and the reader-based check imports the detector. It imports nothing. It reads Bash
// and PowerShell command lines well enough to find a program call at the start of every simple
// command (after `&&`, `;`, `|`, `&`, a new line, `(`, `$(`, a backtick), with quotes removed, a
// path or `.exe` on the program, leading variable assignments, shell keywords and wrappers like
// `env`, `sudo -u x` or `timeout 30`, inside `bash -c` / `cmd /c` / `pwsh -Command` strings, and
// as the program of PowerShell's `Start-Process` or .NET's `[Diagnostics.Process]::Start(...)`.
// It errs toward blocking: a command nested deeper than it reads is blocked.

/**
 * `too-deep`: shells or substitutions nested deeper than the matcher reads, or a launcher of a
 * PR tool in a text too long for the launcher scan.
 */
export type PrCommandKind =
  'gh-pr-create' | 'gh-pr-merge' | 'glab-mr-create' | 'glab-mr-merge' | 'too-deep';

export const PR_BLOCK_REASON =
  'Orchtopus does not let sessions create or merge pull requests or merge requests. Commit and push your branch instead; Orchtopus opens the pull request after the user releases the work.';

interface Lexed {
  segments: string[][];
  /** Command substitutions found inside double quotes; checked as commands of their own. */
  nested: string[];
}

const SEPARATORS = new Set(['&', '|', ';', '(', ')', '{', '}', '`', '<', '>', '\n', '\r']);
const BLANKS = new Set([' ', '\t']);
const MAX_DEPTH = 4;
/**
 * The launcher scan is quadratic in the number of words; a longer text is not scanned for
 * launchers. The detector holds any text longer than its `maxTextLength` (10,000) as `too-long`.
 */
export const LAUNCHER_SCAN_LIMIT = 10_000;
/** A launcher and a PR tool anywhere in a text too long to scan: blocked (linear checks). */
const LONG_LAUNCHER = /start-process|\bsaps\b|::start|\bstart\b/i;
const LONG_TOOL = /\b(?:gh|glab|hub)\b/i;

/** Index of the `)` that closes the `(` before `start`, or the end of the text. */
function closingParen(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return text.length;
}

function lex(command: string): Lexed {
  const segments: string[][] = [];
  const nested: string[] = [];
  let segment: string[] = [];
  let word: string | null = null;

  const endWord = (): void => {
    if (word !== null) segment.push(word);
    word = null;
  };
  const endSegment = (): void => {
    endWord();
    if (segment.length > 0) segments.push(segment);
    segment = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (BLANKS.has(ch)) {
      endWord();
    } else if (SEPARATORS.has(ch)) {
      endSegment();
    } else if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end;
      word = (word ?? '') + command.slice(i + 1, stop);
      i = stop;
    } else if (ch === '"') {
      let text = '';
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const c = command.charAt(j);
        if (c === '\\' && (command[j + 1] === '"' || command[j + 1] === '\\')) {
          text += command.charAt(j + 1);
          j++;
        } else if (c === '$' && command[j + 1] === '(') {
          const close = closingParen(command, j + 2);
          nested.push(command.slice(j + 2, close));
          text += command.slice(j, close + 1);
          j = close;
        } else if (c === '`') {
          const end = command.indexOf('`', j + 1);
          const stop = end === -1 ? command.length : end;
          nested.push(command.slice(j + 1, stop));
          text += command.slice(j, stop + 1);
          j = stop;
        } else {
          text += c;
        }
      }
      word = (word ?? '') + text;
      i = j;
    } else {
      word = (word ?? '') + ch;
    }
  }
  endSegment();
  return { segments, nested };
}

/** The program name as a shell finds it: no folder, no extension, lower case. */
function programName(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? '';
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
}

const WRAPPERS = new Set([
  'env',
  'command',
  'exec',
  'time',
  'nohup',
  'sudo',
  'nice',
  'start',
  'timeout',
  'xargs',
  'npx',
  'wsl',
]);
/** POSIX shells, where `-c` can be combined with other flags (`-lc`, `-ec`). */
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const SHELLS = new Set([...POSIX_SHELLS, 'cmd', 'pwsh', 'powershell']);
const SHELL_COMMAND_FLAGS = new Set(['-c', '/c', '/k', '-command', '/command']);
const POSIX_COMMAND_FLAG = /^-[a-z]*c[a-z]*$/;
/** Shell keywords that can stand before a command; skipped like assignments. */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** gh and glab options that take a separate value. */
const VALUE_FLAGS = new Set(['-r', '--repo', '--hostname']);

const TOOLS: Readonly<
  Record<string, { group: string; create: PrCommandKind; merge: PrCommandKind }>
> = {
  gh: { group: 'pr', create: 'gh-pr-create', merge: 'gh-pr-merge' },
  glab: { group: 'mr', create: 'glab-mr-create', merge: 'glab-mr-merge' },
};

/** The first two arguments that are not options. */
function positionals(args: readonly string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length && found.length < 2; i++) {
    const arg = args[i] ?? '';
    if (arg.startsWith('-')) {
      if (VALUE_FLAGS.has(arg.toLowerCase())) i++;
      continue;
    }
    found.push(arg.toLowerCase());
  }
  return found;
}

function isCommandFlag(shell: string, arg: string): boolean {
  const flag = arg.toLowerCase();
  return (
    SHELL_COMMAND_FLAGS.has(flag) || (POSIX_SHELLS.has(shell) && POSIX_COMMAND_FLAG.test(flag))
  );
}

/** Checks the program at `words[i]` with its arguments. */
function detectProgram(words: readonly string[], i: number, depth: number): PrCommandKind | null {
  const program = programName(words[i] ?? '');
  const args = words.slice(i + 1);

  if (SHELLS.has(program)) {
    const flag = args.findIndex((arg) => isCommandFlag(program, arg));
    return flag === -1 ? null : detect(args.slice(flag + 1).join(' '), depth + 1);
  }

  const tool = TOOLS[program];
  if (tool === undefined) return null;
  const [group, action] = positionals(args);
  if (group !== tool.group) return null;
  if (action === 'create' || action === 'new') return tool.create;
  // `glab mr accept` is an alias of `glab mr merge`.
  if (action === 'merge' || (program === 'glab' && action === 'accept')) return tool.merge;
  return null;
}

/** Index of the program word: leading assignments, keywords and empty words are skipped. */
function commandStart(words: readonly string[]): number {
  let i = 0;
  while (i < words.length) {
    const word = words[i] ?? '';
    if (!(ASSIGNMENT.test(word) || KEYWORDS.has(word) || word === '.' || word === '')) break;
    i++;
  }
  return i;
}

/** PowerShell `Start-Process` and its aliases; `start` is one too and also cmd's `start`. */
const LAUNCHERS = new Set(['start-process', 'saps', 'start']);
/** .NET `Process.Start` as a PowerShell static call; found anywhere in a command. */
const PROCESS_START = /^\[(system\.)?diagnostics\.process\]::start$/i;
/**
 * Opens the parentheses of `@(...)` arrays and `::Start(...)` calls, so a launcher's whole
 * argument list lexes as one segment. Used only for launcher segments: elsewhere `(` and `)`
 * still separate commands.
 */
const LAUNCH_PARENS = /@\(|(\]::start)\s*\(|\)/gi;

function launcherText(command: string): string {
  return command.replace(LAUNCH_PARENS, (_match, call: string | undefined) =>
    call === undefined ? ' ' : `${call} `,
  );
}

/**
 * Checks a program started through `Start-Process gh -ArgumentList pr,merge` or
 * `[Diagnostics.Process]::Start('gh', 'pr merge 1')`. Argument lists arrive as comma lists or
 * one string, and `-FilePath` can stand after `-ArgumentList`, so the words are split at commas
 * and blanks and every tool or shell among them is checked with all other words as arguments.
 */
function detectLauncher(words: readonly string[], depth: number): PrCommandKind | null {
  const start = commandStart(words);
  const at = words.findIndex(
    (word, i) =>
      PROCESS_START.test(word) ||
      programName(word) === 'start-process' ||
      (i === start && LAUNCHERS.has(programName(word))),
  );
  if (at === -1) return null;
  const rest = words
    .slice(at + 1)
    .flatMap((word) => word.split(/[\s,]+/))
    .filter((word) => word !== '' && word !== '@');
  for (let j = 0; j < rest.length; j++) {
    const program = programName(rest[j] ?? '');
    if (TOOLS[program] === undefined && !SHELLS.has(program)) continue;
    const reordered = [rest[j] ?? '', ...rest.slice(0, j), ...rest.slice(j + 1)];
    const kind = detectProgram(reordered, 0, depth);
    if (kind !== null) return kind;
  }
  return null;
}

function detectSegment(words: readonly string[], depth: number): PrCommandKind | null {
  const i = commandStart(words);
  if (i >= words.length) return null;
  if (!WRAPPERS.has(programName(words[i] ?? ''))) return detectProgram(words, i, depth);
  // Wrapper options may take values (`nice -n 10`, `sudo -u x`, `timeout 30`), so every later
  // word that names a tool or a shell is checked.
  for (let j = i + 1; j < words.length; j++) {
    const program = programName(words[j] ?? '');
    if (TOOLS[program] === undefined && !SHELLS.has(program)) continue;
    const kind = detectProgram(words, j, depth);
    if (kind !== null) return kind;
  }
  return null;
}

function detect(command: string, depth: number): PrCommandKind | null {
  // Errs toward blocking: a command nested this deep is not read, so it cannot be ruled out.
  if (depth > MAX_DEPTH) return 'too-deep';
  const { segments, nested } = lex(command);
  for (const words of segments) {
    const kind = detectSegment(words, depth);
    if (kind !== null) return kind;
  }
  for (const inner of nested) {
    const kind = detect(inner, depth + 1);
    if (kind !== null) return kind;
  }
  if (command.length > LAUNCHER_SCAN_LIMIT) {
    return LONG_LAUNCHER.test(command) && LONG_TOOL.test(command) ? 'too-deep' : null;
  }
  for (const words of lex(launcherText(command)).segments) {
    const kind = detectLauncher(words, depth);
    if (kind !== null) return kind;
  }
  return null;
}

/**
 * Async so the M2 detector can sit behind it (Task 8) without changing its callers. A failure
 * inside the matcher is a rejection, never a sync throw.
 */
export function detectPrCommand(command: string): Promise<{ kind: PrCommandKind } | null> {
  try {
    const kind = detect(command, 0);
    return Promise.resolve(kind === null ? null : { kind });
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}
