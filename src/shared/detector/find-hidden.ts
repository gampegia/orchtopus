// Finds hidden characters in command text (Review Focus 4) and says whether each sits inside
// quotes as the given shell reads them. A hidden character outside quotes can change what a
// program or option word means without the card showing it; inside quotes it is data.
// An escaped character (`\x` in Bash, `` `x `` in PowerShell, `^x` in cmd.exe) counts as not
// quoted, so an escape never hides one.
import { isHiddenChar, type HiddenChar } from '../hidden-chars';
import type { ShellKind } from './types';

type Quote = null | 'single' | 'double' | 'ansi';

/** PowerShell also accepts typographic quotes as string delimiters. */
const PS_SINGLE = new Set(["'", '‘', '’', '‚', '‛']);
const PS_DOUBLE = new Set(['"', '“', '”', '„']);

interface Step {
  quote: Quote;
  /** The next character is escaped. */
  escape: boolean;
  /** The next character belongs to this one (`''` or `""` inside a PowerShell string). */
  pair: boolean;
}

function bashStep(quote: Quote, ch: string, next: string): Step {
  const step: Step = { quote, escape: false, pair: false };
  if (quote === null) {
    if (ch === '\\') step.escape = true;
    else if (ch === '$' && next === "'") {
      step.quote = 'ansi';
      step.pair = true;
    } else if (ch === "'") step.quote = 'single';
    else if (ch === '"') step.quote = 'double';
  } else if (quote === 'single') {
    if (ch === "'") step.quote = null;
  } else if (ch === '\\') step.escape = true;
  else if ((quote === 'ansi' && ch === "'") || (quote === 'double' && ch === '"')) {
    step.quote = null;
  }
  return step;
}

function pwshStep(quote: Quote, ch: string, next: string): Step {
  const step: Step = { quote, escape: false, pair: false };
  if (quote === null) {
    if (ch === '`') step.escape = true;
    else if (PS_SINGLE.has(ch)) step.quote = 'single';
    else if (PS_DOUBLE.has(ch)) step.quote = 'double';
  } else if (quote === 'single') {
    if (PS_SINGLE.has(ch)) {
      if (PS_SINGLE.has(next)) step.pair = true;
      else step.quote = null;
    }
  } else if (ch === '`') step.escape = true;
  else if (PS_DOUBLE.has(ch)) {
    if (PS_DOUBLE.has(next)) step.pair = true;
    else step.quote = null;
  }
  return step;
}

function cmdStep(quote: Quote, ch: string): Step {
  const step: Step = { quote, escape: false, pair: false };
  if (quote === null) {
    if (ch === '^') step.escape = true;
    else if (ch === '"') step.quote = 'double';
  } else if (ch === '"') step.quote = null;
  return step;
}

export function findHiddenChars(text: string, shell: ShellKind): HiddenChar[] {
  const out: HiddenChar[] = [];
  const chars = Array.from(text);
  let quote: Quote = null;
  let index = 0;
  let escaped = false;
  let skip = false;
  for (let k = 0; k < chars.length; k++) {
    const ch = chars[k] ?? '';
    const codePoint = ch.codePointAt(0) ?? 0;
    if (isHiddenChar(codePoint)) {
      out.push({ index, codePoint, quoted: quote !== null && !escaped });
    }
    index += ch.length;
    if (escaped || skip) {
      escaped = false;
      skip = false;
      continue;
    }
    const next = chars[k + 1] ?? '';
    const step: Step =
      shell === 'bash'
        ? bashStep(quote, ch, next)
        : shell === 'pwsh'
          ? pwshStep(quote, ch, next)
          : cmdStep(quote, ch);
    quote = step.quote;
    escaped = step.escape;
    skip = step.pair;
  }
  return out;
}
