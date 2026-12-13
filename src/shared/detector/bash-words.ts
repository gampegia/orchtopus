// Bash words with what the text itself tells about them (round 4): a variable assigned a literal
// earlier in the same text (`f=.env; cat "$f"`), a for-loop word, and brace expansion
// (`cat .{env,gitignore}`). A word with anything else computed stays computed.
import type { Word } from 'unbash';

type AnyPart = { readonly type?: string; readonly text?: string; readonly value?: string } & Record<
  string,
  unknown
>;

/** Variables with a known literal value; null: assigned something not known. */
export type BashVars = ReadonlyMap<string, string | null>;

/** At most this many words come out of one word (brace expansion). */
export const MAX_WORDS = 64;

function partsOf(node: unknown): AnyPart[] {
  if (node === null || typeof node !== 'object') return [];
  const parts = (node as { parts?: unknown }).parts;
  return Array.isArray(parts) ? (parts as AnyPart[]) : [];
}

/** Characters that make an unquoted expansion split or glob: its value is then not one word. */
const SPLITS = /[\s*?[]/;

/** The cross product of word lists; null when it grows past the bound. */
function cross(acc: string[], values: readonly string[]): string[] | null {
  if (acc.length * values.length > MAX_WORDS) return null;
  return acc.flatMap((a) => values.map((v) => a + v));
}

/** The value of `$name` or `${name}`; null when not a plain variable with a known value. */
function expansionValue(part: AnyPart, vars: BashVars): string | null {
  let name: string | undefined;
  if (part.type === 'SimpleExpansion') name = (part.text ?? '').slice(1);
  else if (part.type === 'ParameterExpansion') {
    if (part.operation !== undefined || part.prefix !== undefined || part.index !== undefined) {
      return null;
    }
    name = typeof part.parameter === 'string' ? part.parameter : undefined;
  }
  if (name === undefined || !/^[A-Za-z_]\w*$/.test(name)) return null;
  return vars.get(name) ?? null;
}

/** The values of one part; null when it is computed or unknown. */
function partValues(
  part: AnyPart,
  vars: BashVars,
  quoted: boolean,
  braces: boolean,
): string[] | null {
  switch (part.type) {
    case 'Literal':
    case 'SingleQuoted':
    case 'AnsiCQuoted':
      return [part.value ?? ''];
    case 'Glob':
      return [part.text ?? ''];
    case 'DoubleQuoted': {
      let acc = [''];
      for (const child of partsOf(part)) {
        const values = partValues(child, vars, true, false);
        if (values === null) return null;
        const next = cross(acc, values);
        if (next === null) return null;
        acc = next;
      }
      return acc;
    }
    case 'SimpleExpansion':
    case 'ParameterExpansion': {
      const value = expansionValue(part, vars);
      if (value === null || (!quoted && (SPLITS.test(value) || value === ''))) return null;
      return [value];
    }
    case 'BraceExpansion':
      return braces ? expandBraces(part.text ?? '') : [part.text ?? ''];
    default:
      return null;
  }
}

/**
 * The words a Bash word becomes, with known variables put in and braces expanded; null when a
 * part is computed (a substitution, an unknown variable, an unquoted value that would split).
 * `braces: false` for an assignment's value, which Bash does not brace-expand.
 */
export function resolveWord(word: Word, vars: BashVars, braces = true): string[] | null {
  const parts = partsOf(word);
  if (parts.length === 0) return [word.value];
  let acc = [''];
  for (const part of parts) {
    const values = partValues(part, vars, false, braces);
    if (values === null) return null;
    const next = cross(acc, values);
    if (next === null) return null;
    acc = next;
  }
  return acc;
}

/** The word has a glob part outside quotes (the expanded words are globs too). */
export function hasGlobPart(word: Word): boolean {
  return partsOf(word).some((p) => p.type === 'Glob' || p.type === 'ExtendedGlob');
}

/** The items of `{a,b}` at the top level of `body`; null when there is no top-level comma. */
function commaItems(body: string): string[] | null {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charAt(i);
    if (ch === '\\') i++;
    else if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      items.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (items.length === 0) return null;
  items.push(body.slice(start));
  return items;
}

/** `{1..3}`, `{a..c}`, `{0..10..2}`; null when not a sequence, `long` when too long. */
function sequence(body: string): string[] | 'long' | null {
  const m = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
  if (m === null) return null;
  const [from, to] = [m[1] ?? '', m[2] ?? ''];
  const numeric = /\d/.test(from) && /\d/.test(to);
  if (!numeric && (/\d/.test(from) || /\d/.test(to))) return null;
  const a = numeric ? Number(from) : from.charCodeAt(0);
  const b = numeric ? Number(to) : to.charCodeAt(0);
  const step = Math.abs(Number(m[3] ?? 1)) || 1;
  if (Math.abs(b - a) / step + 1 > MAX_WORDS) return 'long';
  const out: string[] = [];
  for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? step : -step) {
    out.push(numeric ? String(v) : String.fromCharCode(v));
  }
  return out;
}

/**
 * Bash brace expansion of a literal text (`{env,gitignore}`, `x{a,{b,c}}y`, `{1..3}`); null
 * when it holds an expansion or grows past the bound. A brace without a comma or a sequence
 * stays as it is.
 */
export function expandBraces(text: string): string[] | null {
  if (/[$`]/.test(text)) return null;
  let open = -1;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) open = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth !== 0) continue;
      const body = text.slice(open + 1, i);
      const items = commaItems(body) ?? sequence(body);
      if (items === 'long') return null;
      if (items === null) continue;
      const head = text.slice(0, open);
      const tails = expandBraces(text.slice(i + 1));
      if (tails === null) return null;
      const out: string[] = [];
      for (const item of items) {
        const inner = expandBraces(item);
        if (inner === null) return null;
        for (const v of inner) for (const t of tails) out.push(head + v + t);
        if (out.length > MAX_WORDS) return null;
      }
      return out;
    }
  }
  return [text];
}
