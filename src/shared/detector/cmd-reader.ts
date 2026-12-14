// cmd.exe reader: a small splitter for the text of `cmd /c` (ported from the spike). It splits
// on `&`, `&&`, `||`, `|`, newlines and parentheses, drops `if <condition>`, `else`,
// `for ... do` and `do`, and hands each command to the normaliser. A condition it does not
// know is reported, never guessed.
import { loseCwd } from './cwd';
import { emitCall, type RawCall, type Scope } from './normalise';
import { cmdLine } from './shells';
import type { PendingText, ReadContext } from './read';
import type { NormalCall } from './types';

type Redirect = NormalCall['redirects'][number];

interface Segment {
  words: string[];
  /** Parallel to `words`: the word had double quotes (a `start` title). */
  quoted: boolean[];
  /** Parallel to `words`: positions of unquoted `,` `;` `=` in the word (cmd.exe delimiters). */
  cuts: number[][];
  /** Why the segment may not run; null when it always runs in order. */
  conditional: string | null;
  /** The previous segment pipes into this one. */
  piped: boolean;
  /** The segment stands right of `&&` in its chain. */
  afterAnd: boolean;
  /** The chain of `&&`/`||` the segment belongs to; a plain `&` or a new line starts the next. */
  chain: number;
  /** `>`, `>>`, `n>`, `n>&m` and `<` with their targets, outside quotes and carets. */
  redirects: Redirect[];
}

interface Group {
  conditional: string | null;
}

/** cmd.exe internal commands: `,` `;` `=` separate their words. */
const INTERNAL = new Set([
  ...['cd', 'chdir', 'rd', 'rmdir', 'del', 'erase', 'md', 'mkdir', 'copy', 'move'],
  ...['ren', 'rename', 'type', 'pushd', 'popd'],
]);

const headOf = (word: string): string => word.toLowerCase().replace(/^@/, '');

/** The end of a `for` set that starts at `open`: the first `)` outside quotes; -1 if none. */
function setEnd(text: string, open: number): number {
  let quote: string | null = null;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '`' || ch === '"') quote = ch;
    else if (ch === ')') return i;
  }
  return -1;
}

/** A `%X%` or `!X!` that cmd.exe expands before it runs the command. */
const EXPANDED = /%[^%\s]+%|![^!\s]+!/;

/**
 * Reads the redirect whose operator starts at `at` (a `>` or `<` outside quotes). `fd` is a
 * digit glued in front of it (`2>`). Returns the redirect and the index of its last character.
 */
function readRedirect(
  text: string,
  at: number,
  fd: string,
  stop: (ch: string) => boolean,
): { redirect: Redirect; end: number } {
  let i = at;
  let op = fd + (text[i] ?? '');
  if (text[i] === '>' && text[i + 1] === '>') op += text[++i] ?? '';
  // `2>&1`: a handle, no file.
  const handle = /^&\d/.exec(text.slice(i + 1, i + 3));
  if (handle !== null && op.includes('>')) {
    return { redirect: { op: `${op}${handle[0]}`, target: '', wild: false }, end: i + 2 };
  }
  i++;
  while (i < text.length && /[ \t]/.test(text[i] ?? '')) i++;
  let target = '';
  let quoted = false;
  for (; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (ch === '^' && !quoted) {
      target += text[++i] ?? '';
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (/\s/.test(ch) || '&|<>'.includes(ch) || stop(ch))) break;
    target += ch;
  }
  return { redirect: { op, target, wild: EXPANDED.test(target) }, end: i - 1 };
}

/**
 * Splits cmd.exe text into commands and words. Carets escape, double quotes group, whitespace
 * separates words. Unquoted `,` `;` and a single `=` are recorded as cuts; `==` is not one.
 */
export function splitCmd(text: string): Segment[] {
  const segments: Segment[] = [];
  const groups: Group[] = [{ conditional: null }];
  let words: string[] = [];
  let quotedWords: boolean[] = [];
  let cuts: number[][] = [];
  let redirects: Redirect[] = [];
  let word = '';
  let wordCuts: number[] = [];
  let wordQuoted = false;
  let quoted = false;
  let afterOr = false;
  let afterAnd = false;
  let chain = 0;
  let piped = false;
  let pipeNext = false;

  const current = (): Group => groups[groups.length - 1] ?? { conditional: null };
  const endWord = (): void => {
    if (word !== '' || wordQuoted) {
      words.push(word);
      quotedWords.push(wordQuoted);
      cuts.push(wordCuts);
    }
    word = '';
    wordCuts = [];
    wordQuoted = false;
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) {
      const reason =
        current().conditional ??
        (afterOr ? 'a cd right of ||' : piped || pipeNext ? 'a cd inside a pipeline' : null);
      segments.push({
        words,
        quoted: quotedWords,
        cuts,
        conditional: reason,
        piped,
        afterAnd,
        chain,
        redirects,
      });
    }
    words = [];
    quotedWords = [];
    cuts = [];
    redirects = [];
    piped = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (ch === '^' && !quoted) {
      const escaped = text[++i] ?? '';
      // cmd.exe drops the caret; the program still splits its command line at the blank
      // (`git reset^ --hard` is `git reset --hard`, round 4).
      if (escaped === ' ' || escaped === '\t') endWord();
      else word += escaped;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      wordQuoted = true;
      continue;
    }
    if (quoted) {
      word += ch;
      continue;
    }
    if (ch === '(') {
      endWord();
      const head = (words[0] ?? '').toLowerCase().replace(/^@/, '');
      if (head === 'for' && (words[words.length - 1] ?? '').toLowerCase() === 'in') {
        // The set of a for loop is one word: a list, a string, a file or a command.
        const close = setEnd(text, i);
        const end = close === -1 ? text.length - 1 : close;
        words.push(text.slice(i, end + 1));
        quotedWords.push(false);
        cuts.push([]);
        i = end;
        continue;
      }
      // `if exist x (`, `else (`, `do (`: the group runs under the header's condition.
      const header = ['if', 'else', 'for', 'do'].includes(head);
      const reason = header ? `a cd inside ${head}` : afterOr ? 'a cd right of ||' : null;
      endSegment();
      groups.push({ conditional: current().conditional ?? reason });
      continue;
    }
    if (ch === ')' && groups.length > 1) {
      endSegment();
      groups.pop();
      continue;
    }
    if (ch === '&' || ch === '|' || ch === '\n') {
      const double = text[i + 1] === ch;
      pipeNext = ch === '|' && !double;
      endSegment();
      if (double) i++;
      // After `||` every later command may not run, until a plain `&` or a new line.
      if (ch === '|' && double) afterOr = true;
      else if (ch === '&' && double) afterAnd = true;
      else if (ch === '\n' || ch === '&') {
        afterOr = false;
        afterAnd = false;
        chain++;
      }
      piped = pipeNext;
      pipeNext = false;
      continue;
    }
    if (ch === '>' || ch === '<') {
      // A single digit glued in front is the handle (`2>nul`); any other word ends here.
      const fd = /^\d$/.test(word) && !wordQuoted ? word : '';
      if (fd !== '') word = '';
      endWord();
      const read = readRedirect(text, i, fd, (c) => c === ')' && groups.length > 1);
      redirects.push(read.redirect);
      i = read.end;
      continue;
    }
    if (ch === '=' && text[i + 1] === '=') {
      word += '==';
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    // `,` `;` `=` stay in the word with their position: whether they split it depends on the
    // command that runs, known only after `if`, `for` and `call` (see `commandWords`).
    if (/[,;=]/.test(ch)) wordCuts.push(word.length);
    word += ch;
  }
  endSegment();
  return segments;
}

const CMD_COMPARE = new Set(['==', 'equ', 'neq', 'lss', 'leq', 'gtr', 'geq']);

/** Words of `if <condition>` after `if`, from index `i`; null for a condition not known. */
function conditionLength(s: string[], i: number): number | null {
  const w = (s[i] ?? '').toLowerCase();
  const next = (s[i + 1] ?? '').toLowerCase();
  if (['exist', 'defined', 'errorlevel', 'cmdextversion'].includes(w)) return 2;
  if (w.endsWith('==') && w.length > 2) return 2; // `a== b`
  if (w.includes('==') && w !== '==') return 1; // `a==b`
  if (next.startsWith('==') && next !== '==') return 2; // `a ==b`
  if (CMD_COMPARE.has(next)) return 3; // `a == b`, `a equ b`
  return null;
}

/** Where the command starts after `if <condition>`, `else`, `for ... do`, `do`; null if unknown. */
function commandStart(seg: string[]): { start: number; keyword: string | null } | null {
  let i = 0;
  let keyword: string | null = null;
  for (;;) {
    const head = (seg[i] ?? '').toLowerCase().replace(/^@/, '');
    if (head === 'else' || head === 'do') {
      i++;
    } else if (head === 'for') {
      const d = seg.findIndex((w, k) => k > i && w.toLowerCase() === 'do');
      i = d === -1 ? seg.length : d + 1;
    } else if (head === 'if') {
      let k = i + 1;
      if ((seg[k] ?? '').toLowerCase() === '/i') k++;
      if ((seg[k] ?? '').toLowerCase() === 'not') k++;
      const length = conditionLength(seg, k);
      if (length === null) return null;
      i = k + length;
    } else {
      return { start: i, keyword };
    }
    keyword ??= head;
  }
}

const VARIABLE = /%[^%\s]+%?|![^!\s]+!/;

/** A `for` set: a command it runs, files it reads or names, a string, or unclear. */
type ForSet =
  { kind: 'command'; text: string } | { kind: 'data'; files: string[] } | { kind: 'unknown' };

/** What the set of a `for` loop is: a command (`for /f` with `'...'`), data, or unclear. */
function forSet(words: string[]): ForSet | null {
  if ((words[0] ?? '').toLowerCase().replace(/^@/, '') !== 'for') return null;
  const inAt = words.findIndex((w) => w.toLowerCase() === 'in');
  const set = words[inAt + 1];
  if (inAt === -1 || set === undefined || !set.startsWith('(')) return null;
  const options = words.slice(1, inAt).map((w) => w.toLowerCase());
  const isF = options.includes('/f');
  const usebackq = options.some((w) => w.includes('usebackq'));
  if (!set.endsWith(')')) return { kind: 'unknown' };
  const inner = set.slice(1, -1).trim();
  const first = inner[0] ?? '';
  if (first === "'" || first === '`' || first === '"') {
    if (inner.length < 2 || !inner.endsWith(first)) return { kind: 'unknown' };
    const body = inner.slice(1, -1);
    const runs = isF && ((first === "'" && !usebackq) || (first === '`' && usebackq));
    // The set runs with `cmd /c`, which drops the outer quotes of its line (round 3).
    if (runs) return { kind: 'command', text: cmdLine(body) };
    // `for /f "usebackq" %l in ("a b.txt")`: a quoted file name.
    return { kind: 'data', files: isF && usebackq && first === '"' ? [body] : [] };
  }
  if (/['`"]/.test(inner)) return { kind: 'unknown' };
  // `for /f %l in (.env)` reads the files; a plain `for` names them.
  return { kind: 'data', files: inner.split(/[\s,;]+/).filter((w) => w !== '') };
}

/** Internal commands whose name ends at `.`, `\`, `/`, `+` or `[` (`cd..`, `rd.\x`). */
const INTERNAL_GLUED =
  /^(@?(?:cd|chdir|rd|rmdir|del|erase|md|mkdir|copy|move|ren|rename|type|echo|pushd|popd))([.\\/+[].*)$/is;
/** Switches written together (`/s/q`, `/a:h/s`). */
const GLUED_SWITCHES = /^(\/[a-z0-9?](:[^/\s]*)?){2,}$/i;

/** The program word and its arguments, split where cmd.exe splits them. */
function wordsOf(seg: string[]): string[] {
  const out = [...seg];
  const first = out[0] ?? '';
  // cmd.exe ends an internal command name at `.` or `\` and any program word at a slash.
  const glued = INTERNAL_GLUED.exec(first) ?? /^([^/:\s]+)(\/.+)$/.exec(first);
  if (glued !== null) out.splice(0, 1, glued[1] ?? '', glued[2] ?? '');
  return [
    out[0] ?? '',
    ...out.slice(1).flatMap((a) => (GLUED_SWITCHES.test(a) ? a.split(/(?=\/)/) : [a])),
  ];
}

/**
 * `start [switches] "title" program`: the first quoted word before the program is the window
 * title, also when it is empty or comes after switches (`start /wait "" prog`).
 */
function withoutTitle(words: string[], quoted: boolean[]): string[] {
  for (let i = 1; i < words.length; i++) {
    if (quoted[i] === true) return [...words.slice(0, i), ...words.slice(i + 1)];
    const word = (words[i] ?? '').toLowerCase();
    if (!word.startsWith('/')) return words; // the program: no title
    if (word === '/d') i++; // `/d path`
  }
  return words;
}

interface Piece {
  text: string;
  /** The index of the word the piece comes from, and where the piece ends in it. */
  word: number;
  end: number;
}

/** Every word cut at its delimiters: how a keyword or an internal command reads it. */
function piecesOf(segment: Segment): Piece[] {
  const out: Piece[] = [];
  segment.words.forEach((word, wi) => {
    let start = 0;
    for (const cut of [...(segment.cuts[wi] ?? []), word.length]) {
      if (cut > start) out.push({ text: word.slice(start, cut), word: wi, end: cut });
      start = cut + 1;
    }
  });
  return out;
}

/** The internal command a program word names (`rd` in `rd.\x` or `rd/s`). */
const internalName = (word: string): string => headOf(word).split(/[.\\/+[]/)[0] ?? '';

/**
 * The words of the command that starts at piece `start`. An internal command (also behind
 * `call`) has its words cut at `,` `;` `=`; any other program gets its tail as written, as
 * cmd.exe passes it (`powershell -c a;b` runs both statements).
 */
function commandWords(
  segment: Segment,
  pieces: Piece[],
  start: number,
): { words: string[]; quoted: boolean[] } | null {
  const first = pieces[start];
  if (first === undefined) return null;
  const head = internalName(first.text);
  const runs = head === 'call' ? internalName(pieces[start + 1]?.text ?? '') : head;
  if (INTERNAL.has(runs)) {
    const rest = pieces.slice(start);
    return {
      words: rest.map((p) => p.text),
      quoted: rest.map((p) => segment.quoted[p.word] ?? false),
    };
  }
  const words = [first.text];
  const quoted = [segment.quoted[first.word] ?? false];
  const tail = (segment.words[first.word] ?? '').slice(first.end);
  if (tail !== '') {
    words.push(tail);
    quoted.push(segment.quoted[first.word] ?? false);
  }
  for (let wi = first.word + 1; wi < segment.words.length; wi++) {
    words.push(segment.words[wi] ?? '');
    quoted.push(segment.quoted[wi] ?? false);
  }
  return { words, quoted };
}

export function readCmd(ctx: ReadContext, item: PendingText): void {
  let prev: NormalCall['fromPipe'] = null;
  // The chain a location move right of `&&` ran in; after it the move may not have run.
  let movedIn: number | null = null;
  for (const segment of splitCmd(item.text)) {
    if (movedIn !== null && segment.chain !== movedIn) {
      loseCwd(item.cwd, 'a cd right of &&');
      movedIn = null;
    }
    const pieces = piecesOf(segment);
    const texts = pieces.map((p) => p.text);
    const set = forSet(texts);
    if (set?.kind === 'command')
      ctx.nested(set.text, 'cmd', item.depth + 1, item.cwd, item.wrappers);
    if (set?.kind === 'data' && set.files.length > 0) {
      // The set's files as the words of a `for` call, so the path checks see them.
      emitCall(
        ctx,
        {
          shell: 'cmd',
          name: 'for',
          computedName: false,
          args: set.files,
          wild: set.files.map((f) => (VARIABLE.test(f) ? 'any' : null)),
          globs: set.files.map((f) => /[*?]/.test(f)),
          text: segment.words.join(' '),
          fromPipe: null,
          stdinText: null,
          stdinDynamic: false,
          redirects: [],
          depth: item.depth,
        },
        { cwd: item.cwd, conditional: segment.conditional, wrappers: item.wrappers },
      );
    }
    if (set?.kind === 'unknown') {
      ctx.report(
        'unknown-option',
        'a cmd.exe for set the check does not read',
        segment.words.join(' '),
      );
    }
    const at = commandStart(texts);
    if (at === null) {
      ctx.report(
        'unknown-option',
        'a cmd.exe condition the check does not read',
        segment.words.join(' '),
      );
      prev = { literalText: null };
      continue;
    }
    const command = commandWords(segment, pieces, at.start);
    if (command === null) continue;
    let rest = command.words;
    if (headOf(rest[0] ?? '') === 'start') rest = withoutTitle(rest, command.quoted);
    const seg = wordsOf(rest);
    const args = seg.slice(1);
    const raw: RawCall = {
      shell: 'cmd',
      name: seg[0] ?? '',
      computedName: VARIABLE.test(seg[0] ?? ''),
      args,
      // cmd.exe expands %X% and !X! before it splits words, so they can become anything.
      wild: args.map((a) => (VARIABLE.test(a) ? 'any' : null)),
      globs: args.map((a) => /[*?]/.test(a)),
      text: seg.join(' '),
      fromPipe: segment.piped ? prev : null,
      stdinText: null,
      stdinDynamic: false,
      redirects: segment.redirects,
      depth: item.depth,
    };
    const keyword = at.keyword === null ? null : `a cd inside ${at.keyword}`;
    const scope: Scope = {
      cwd: item.cwd,
      conditional: segment.conditional ?? keyword,
      wrappers: item.wrappers,
    };
    const moves = item.cwd.moves;
    prev = emitCall(ctx, raw, scope) ?? { literalText: null };
    if (segment.afterAnd && item.cwd.moves !== moves) movedIn = segment.chain;
  }
  if (movedIn !== null) loseCwd(item.cwd, 'a cd right of &&');
}
