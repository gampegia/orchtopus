// cmd.exe reader: a small splitter for the text of `cmd /c` (ported from the spike). It splits
// on `&`, `&&`, `||`, `|`, newlines and parentheses, drops `if <condition>`, `else`,
// `for ... do` and `do`, and hands each command to the normaliser. A condition it does not
// know is reported, never guessed.
import { loseCwd } from './cwd';
import { emitCall, type RawCall, type Scope } from './normalise';
import type { PendingText, ReadContext } from './read';
import type { NormalCall } from './types';

interface Segment {
  words: string[];
  /** Why the segment may not run; null when it always runs in order. */
  conditional: string | null;
  /** The previous segment pipes into this one. */
  piped: boolean;
  /** The segment stands right of `&&` in its chain. */
  afterAnd: boolean;
  /** The chain of `&&`/`||` the segment belongs to; a plain `&` or a new line starts the next. */
  chain: number;
}

interface Group {
  conditional: string | null;
}

/** Splits cmd.exe text into commands; carets escape, double quotes group. */
export function splitCmd(text: string): Segment[] {
  const segments: Segment[] = [];
  const groups: Group[] = [{ conditional: null }];
  let words: string[] = [];
  let word = '';
  let quoted = false;
  let afterOr = false;
  let afterAnd = false;
  let chain = 0;
  let piped = false;
  let pipeNext = false;

  const current = (): Group => groups[groups.length - 1] ?? { conditional: null };
  const endWord = (): void => {
    if (word !== '') words.push(word);
    word = '';
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) {
      const reason =
        current().conditional ??
        (afterOr ? 'a cd right of ||' : piped || pipeNext ? 'a cd inside a pipeline' : null);
      segments.push({ words, conditional: reason, piped, afterAnd, chain });
    }
    words = [];
    piped = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (ch === '^' && !quoted) {
      word += text[++i] ?? '';
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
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
        // The set of a for loop is a word list, not a command group.
        const close = text.indexOf(')', i);
        const end = close === -1 ? text.length : close;
        words.push(text.slice(i, end + 1));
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
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    word += ch;
  }
  endSegment();
  return segments;
}

const CMD_COMPARE = new Set(['==', 'equ', 'neq', 'lss', 'leq', 'gtr', 'geq']);

/** Drops `if <condition>`, `else`, `for ... do` and `do`; null for an unknown condition. */
function unwrapKeywords(seg: string[]): { words: string[]; keyword: string | null } | null {
  let s = seg;
  let keyword: string | null = null;
  for (;;) {
    const head = (s[0] ?? '').toLowerCase().replace(/^@/, '');
    if (head === 'else' || head === 'do') {
      s = s.slice(1);
    } else if (head === 'for') {
      const i = s.findIndex((w) => w.toLowerCase() === 'do');
      s = i === -1 ? [] : s.slice(i + 1);
    } else if (head === 'if') {
      let i = 1;
      if ((s[i] ?? '').toLowerCase() === '/i') i++;
      if ((s[i] ?? '').toLowerCase() === 'not') i++;
      const w = (s[i] ?? '').toLowerCase();
      if (['exist', 'defined', 'errorlevel', 'cmdextversion'].includes(w)) i += 2;
      else if (w.includes('==')) i += 1;
      else if (CMD_COMPARE.has((s[i + 1] ?? '').toLowerCase())) i += 3;
      else return null;
      s = s.slice(i);
    } else {
      return { words: s, keyword };
    }
    keyword ??= head;
  }
}

const VARIABLE = /%[^%\s]+%?|![^!\s]+!/;

/** A `for /f ... in ('command')` set runs that command. */
function forCommand(words: string[]): string | null {
  if ((words[0] ?? '').toLowerCase() !== 'for') return null;
  const set = words.find((w) => /^\('.*'\)$/s.test(w));
  return set === undefined ? null : set.slice(2, -2);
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
    const inner = forCommand(segment.words);
    if (inner !== null) ctx.nested(inner, 'cmd', item.depth + 1, item.cwd, item.wrappers);
    const unwrapped = unwrapKeywords(segment.words);
    if (unwrapped === null) {
      ctx.report(
        'unknown-option',
        'a cmd.exe condition the check does not read',
        segment.words.join(' '),
      );
      prev = { literalText: null };
      continue;
    }
    const seg = [...unwrapped.words];
    if (seg.length === 0) continue;
    // cmd.exe ends the program word at a slash (`rd/s/q build` is `rd /s/q build`).
    const glued = /^([^/:\s]+)(\/.+)$/.exec(seg[0] ?? '');
    if (glued !== null) seg.splice(0, 1, glued[1] ?? '', glued[2] ?? '');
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
      redirects: [],
      depth: item.depth,
    };
    const keyword = unwrapped.keyword === null ? null : `a cd inside ${unwrapped.keyword}`;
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
