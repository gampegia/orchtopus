// The guard's fast local PR check: finds `gh pr create`, `gh pr merge`, `glab mr create` and
// `glab mr merge` in a shell command line without the app, and since M3 wave 1 (spec C1) the
// provider API calls, `hub`, GitLab push options and `gh`/`glab alias set` that create or merge
// one. The full reader-based check runs in the app's classify and in the helper's PreToolUse
// `check` (second line).
//
// This is the M1 lexer of src/shared/pr-block.ts, kept here because the guard bundle may hold no
// Node module and the reader-based check imports the detector. It imports only the pure shared
// module src/shared/pr-api.ts, the word-level check the helper uses too. It reads Bash
// and PowerShell command lines well enough to find a program call at the start of every simple
// command (after `&&`, `;`, `|`, `&`, a new line, `(`, `$(`, a backtick), with quotes removed, a
// path or `.exe` on the program, leading variable assignments, shell keywords and wrappers like
// `env`, `sudo -u x` or `timeout 30`, inside `bash -c` / `cmd /c` / `pwsh -Command` strings, and
// as the program of PowerShell's `Start-Process` or .NET's `[Diagnostics.Process]::Start(...)`.
// It errs toward blocking: a command nested deeper than it reads is blocked. A word it cannot
// read (a variable, a file) is not blocked here: the helper's check holds it, also when an
// unquoted variable stands beside a literal create or merge.

import { PR_PROGRAMS, wordsKind, type PrKind, type WordWild } from '../shared/pr-api';

/**
 * `too-deep`: shells or substitutions nested deeper than the matcher reads, or a launcher of a
 * PR tool in a text too long for the launcher scan.
 */
export type PrCommandKind = PrKind | 'too-deep';

export const PR_BLOCK_REASON =
  'Orchtopus does not let sessions create or merge pull requests or merge requests. Commit and push your branch instead; Orchtopus opens the pull request after the user releases the work.';

interface Lexed {
  segments: string[][];
  /**
   * For each word of each segment: a variable or a substitution stands in it outside quotes, so
   * Bash may split it into more words, options included (fix round 2, code B1).
   */
  bare: boolean[][];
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

/** A backtick with a later partner; before a line end it is PowerShell's line continuation. */
function opensSubstitution(command: string, at: number): boolean {
  return !/[\r\n]/.test(command.charAt(at + 1)) && command.includes('`', at + 1);
}

/** `"$@"` and `"${args[@]}"` stay several words inside double quotes. */
const QUOTED_LIST = /\$@|\$\{@|\[@\]/;

/** `cmd`: text for `cmd /c`, where an unquoted `%x%` is replaced before the words are split. */
function lex(command: string, cmd = false): Lexed {
  const segments: string[][] = [];
  const bare: boolean[][] = [];
  const nested: string[] = [];
  let segment: string[] = [];
  let marks: boolean[] = [];
  let word: string | null = null;
  let mark = false;
  /** Inside an unquoted Bash backtick substitution. */
  let substitution = false;
  /** `{` opened inside the current word (`repos/{owner}/{repo}/pulls`): literal, not a group. */
  let braces = 0;

  const endWord = (): void => {
    if (word !== null) {
      segment.push(word);
      marks.push(mark);
    }
    word = null;
    mark = false;
    braces = 0;
  };
  const endSegment = (): void => {
    endWord();
    if (segment.length > 0) {
      segments.push(segment);
      bare.push(marks);
    }
    segment = [];
    marks = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (BLANKS.has(ch)) {
      endWord();
    } else if (ch === '{' && word !== null) {
      word += ch;
      braces++;
    } else if (ch === '}' && braces > 0) {
      word = (word ?? '') + ch;
      braces--;
    } else if (SEPARATORS.has(ch)) {
      if (ch === '`' && substitution) substitution = false;
      else if (ch === '`' && opensSubstitution(command, i)) {
        // The word the substitution stands in; its text is checked as a command of its own.
        word = (word ?? '') + ch;
        mark = true;
        substitution = true;
      }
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
      if (QUOTED_LIST.test(text)) mark = true;
      word = (word ?? '') + text;
      i = j;
    } else {
      if ((ch === '$' && command.charAt(i - 1) !== '\\') || (cmd && ch === '%')) mark = true;
      word = (word ?? '') + ch;
    }
  }
  endSegment();
  return { segments, bare, nested };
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
/**
 * How computed a lexed word looks (quotes are gone): a PowerShell splat, and a word with a
 * variable or a substitution outside quotes (`bare`), may stand for options, as the helper's Bash
 * reader reads it, so a PR call beside one is held by the helper and the app and not denied here
 * (fix round 2, code B1). A quoted variable stands for a positional, and so does `%x%` outside
 * `cmd /c` text.
 */
function wordWild(word: string, bare: boolean): WordWild {
  if (bare || /^@[A-Za-z_]/.test(word)) return 'any';
  if (/\$|%[A-Za-z_][^%\s]*%/.test(word)) return 'pos';
  return null;
}

function isCommandFlag(shell: string, arg: string): boolean {
  const flag = arg.toLowerCase();
  return (
    SHELL_COMMAND_FLAGS.has(flag) || (POSIX_SHELLS.has(shell) && POSIX_COMMAND_FLAG.test(flag))
  );
}

/** Checks the program at `words[i]` with its arguments; `bare` is parallel to `words`. */
function detectProgram(
  words: readonly string[],
  bare: readonly boolean[],
  i: number,
  depth: number,
): PrCommandKind | null {
  const program = programName(words[i] ?? '');
  const args = words.slice(i + 1);

  if (SHELLS.has(program)) {
    const flag = args.findIndex((arg) => isCommandFlag(program, arg));
    if (flag === -1) return null;
    const rest = args.slice(flag + 1);
    // `cmd /c gh alias set prc "api -X POST ..."`: the quotes the lexer removed are put back
    // around a word with blanks, so the inner command keeps its words (M3 wave 1, C1).
    const text =
      rest.length === 1
        ? (rest[0] ?? '')
        : rest.map((w) => (/\s/.test(w) ? `"${w.replace(/"/g, '\\"')}"` : w)).join(' ');
    return detect(text, depth + 1, program === 'cmd');
  }

  if (!PR_PROGRAMS.has(program)) return null;
  const kind = wordsKind(
    program,
    args.map((text, k) => ({ text, wild: wordWild(text, bare[i + 1 + k] ?? false) })),
  );
  return kind === 'unreadable' ? null : kind;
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
    if (!PR_PROGRAMS.has(program) && !SHELLS.has(program)) continue;
    const reordered = [rest[j] ?? '', ...rest.slice(0, j), ...rest.slice(j + 1)];
    // PowerShell text, where an unquoted variable is one argument.
    const kind = detectProgram(reordered, [], 0, depth);
    if (kind !== null) return kind;
  }
  return null;
}

function detectSegment(
  words: readonly string[],
  bare: readonly boolean[],
  depth: number,
): PrCommandKind | null {
  const i = commandStart(words);
  if (i >= words.length) return null;
  if (!WRAPPERS.has(programName(words[i] ?? ''))) {
    return detectProgram(words, bare, i, depth);
  }
  // Wrapper options may take values (`nice -n 10`, `sudo -u x`, `timeout 30`), so every later
  // word that names a tool or a shell is checked.
  for (let j = i + 1; j < words.length; j++) {
    const program = programName(words[j] ?? '');
    if (!PR_PROGRAMS.has(program) && !SHELLS.has(program)) continue;
    const kind = detectProgram(words, bare, j, depth);
    if (kind !== null) return kind;
  }
  return null;
}

function detect(command: string, depth: number, cmd = false): PrCommandKind | null {
  // Errs toward blocking: a command nested this deep is not read, so it cannot be ruled out.
  if (depth > MAX_DEPTH) return 'too-deep';
  const { segments, bare, nested } = lex(command, cmd);
  for (const [n, words] of segments.entries()) {
    const kind = detectSegment(words, bare[n] ?? [], depth);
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
