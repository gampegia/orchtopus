// PowerShell reader: walks the tree-sitter-powershell tree (ported from the spike) and hands
// every command to the normaliser. Location moves count only at statement level; a move inside
// a branch, loop, script block, function, pipeline, sub-expression or right of `||` makes the
// cwd unknown for everything after it. PowerShell reads typographic quotes and dashes like
// ASCII ones, so the reader does too; `@(...)` lists of literals, here-strings and
// `(Join-Path a b)` are read as their values (round 1).
import type { Node, Parser, Tree } from 'web-tree-sitter';
import { loseCwd, unknownCwd, type CwdState } from './cwd';
import { emitCall, programOf, type RawCall, type Scope } from './normalise';
import { LISTING_PROGRAMS } from './program-names';
import type { PendingText, ReadContext } from './read';
import type { NormalCall, Wild } from './types';

/** The loaded grammar as this reader uses it. */
export type TreeParser = Pick<Parser, 'parse'>;

const PS_DYNAMIC = new Set([
  'variable',
  'sub_expression',
  'parenthesized_expression',
  'script_block_expression',
  'invokation_expression',
  'member_access',
]);

function isDynamic(node: Node): boolean {
  if (node.type === 'array_expression') return literalList(node.text) === null;
  if (PS_DYNAMIC.has(node.type)) return true;
  if (node.type === 'verbatim_string_characters') return false;
  return node.namedChildren.some(isDynamic);
}

function named(node: Node): Node[] {
  return node.namedChildren;
}

/** PowerShell takes typographic quotes as ASCII quotes (`“main”` is `"main"`). */
function asciiQuotes(text: string): string {
  return text
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'");
}

/** PowerShell takes an en dash, em dash or horizontal bar as the dash of a parameter. */
const DASHES = /^[\u2013\u2014\u2015]/;

/**
 * One literal item of a list: `'a'`, `"a"` without `$` or a backtick, or a number. A bare
 * word in `@(...)` is a command, not a string.
 */
const LIST_ITEM = /'((?:[^']|'')*)'|"([^"$`]*)"|(-?\d+)(?![\w.])/y;

/** `@('a', "b", c)` as `a,b,c`; null when an item is not a literal. */
function literalList(text: string): string | null {
  return literalItems(text)?.join(',') ?? null;
}

/** The items of `@('a', "b", 1)`; null when an item is not a literal. */
function literalItems(text: string): string[] | null {
  const m = /^@\(\s*([\s\S]*?)\s*\)$/.exec(asciiQuotes(text));
  if (m === null) return null;
  const body = m[1] ?? '';
  if (body === '') return [];
  const items: string[] = [];
  let at = 0;
  for (;;) {
    LIST_ITEM.lastIndex = at;
    const item = LIST_ITEM.exec(body);
    if (item === null) return null;
    items.push(item[1] !== undefined ? item[1].replace(/''/g, "'") : (item[2] ?? item[3] ?? ''));
    at = LIST_ITEM.lastIndex;
    const sep = /^\s*(,|;|\r?\n)\s*/.exec(body.slice(at));
    if (sep === null) return at === body.length ? items : null;
    at += sep[0].length;
  }
}

/** A bare `$name` word with its known plain value (round 4: `Join-Path $cfg x`). */
function knownWord(word: string, vars: Vars): string {
  const name = variableName(word);
  const value = name === null ? undefined : vars.get(name);
  return typeof value === 'string' && !value.startsWith(UNRESOLVED) ? value : word;
}

/** `(Join-Path $HOME '.claude\settings.json')` as `$HOME\.claude\settings.json`; null if not. */
function joinPathValue(text: string, vars: Vars = new Map()): string | null {
  const m = /^\(\s*join-path\s+([\s\S]*?)\s*\)$/i.exec(asciiQuotes(text));
  if (m === null) return null;
  const body = m[1] ?? '';
  const token = /'((?:[^']|'')*)'|"([^"]*)"|([^\s'"()]+)/g;
  if (body.replace(token, '').trim() !== '') return null;
  const parts: string[] = [];
  for (const t of body.matchAll(token)) {
    const word = t[3];
    if (word !== undefined && /^-(path|childpath|additionalchildpath|resolve)$/i.test(word)) {
      continue;
    }
    if (word !== undefined && word.startsWith('-')) return null;
    if (t[2] !== undefined) parts.push(expandVars(t[2], vars));
    else parts.push(t[1] !== undefined ? t[1].replace(/''/g, "'") : knownWord(word ?? '', vars));
  }
  return parts.length < 2 ? null : parts.join('\\');
}

/** One simple item of a .NET argument list: a string or a variable. */
const NET_ITEM = /\s*('(?:[^']|'')*'|"(?:[^"`$]|`.)*"|\$(?:env:)?\w+)\s*(,|$)/y;

/** `([IO.Path]::Combine($HOME, '.claude', 'x'))` as `$HOME\.claude\x`; null if not that. */
function combineValue(text: string, vars: Vars = new Map()): string | null {
  const m = /^\(\s*\[(?:system\.)?io\.path\]::combine\s*\(([\s\S]*)\)\s*\)$/i.exec(
    asciiQuotes(text),
  );
  if (m === null) return null;
  const body = m[1] ?? '';
  const parts: string[] = [];
  let at = 0;
  while (at < body.length) {
    NET_ITEM.lastIndex = at;
    const item = NET_ITEM.exec(body);
    if (item === null) return null;
    const word = item[1] ?? '';
    if (word.startsWith("'")) parts.push(word.slice(1, -1).replace(/''/g, "'"));
    else if (word.startsWith('"')) {
      parts.push(expandVars(word.slice(1, -1).replace(/`(.)/gs, '$1'), vars));
    } else parts.push(knownWord(word, vars));
    at = NET_ITEM.lastIndex;
  }
  return parts.length < 2 ? null : parts.join('\\');
}

/** PowerShell 7's `` `u{6d} `` escape as its character (round 2). */
function unicodeEscapes(text: string): string {
  return text.replace(/`u\{([0-9a-f]{1,6})\}/gi, (match, hex: string) => {
    const code = parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/**
 * An expression in parentheses as a path (round 4): `(Join-Path $cfg x)`, `([IO.Path]::Combine(
 * $d, 'x'))`, `($HOME + '\.claude\x')`, `('{0}\.ssh\x' -f $HOME)`; its text when not one of them.
 */
function expressionValue(text: string, vars: Vars): string {
  const inner = /^\(\s*([\s\S]*?)\s*\)$/.exec(asciiQuotes(text))?.[1];
  return (
    joinPathValue(text, vars) ??
    combineValue(text, vars) ??
    (inner === undefined ? null : (concatValue(inner, vars) ?? formatValue(inner, vars))) ??
    text
  );
}

/** The value of a word: quotes and escapes removed. */
function valueOf(node: Node, vars: Vars = new Map()): string {
  const children = named(node);
  if (node.type === 'array_literal_expression') {
    return children.map((c) => valueOf(c, vars)).join(',');
  }
  if (
    (node.type === 'unary_expression' || node.type === 'string_literal') &&
    children.length === 1
  ) {
    return valueOf(children[0] as Node, vars);
  }
  if (node.type === 'array_expression') return literalList(node.text) ?? node.text;
  if (node.type === 'parenthesized_expression') return expressionValue(node.text, vars);
  const text = asciiQuotes(node.text);
  // Here-strings: `@'` or `@"`, a new line, the text, a new line, `'@` or `"@`.
  const here = /^@(['"])\r?\n([\s\S]*?)\r?\n?\1@$/.exec(text);
  if (here !== null) {
    const body = here[2] ?? '';
    return here[1] === "'" ? body : unicodeEscapes(body).replace(/`(.)/gs, '$1');
  }
  if (/^'.*'$/s.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  const unescaped = unicodeEscapes(text).replace(/`(.)/gs, '$1');
  if (/^".*"$/s.test(text)) return unescaped.slice(1, -1).replace(/""/g, '"');
  return unescaped;
}

interface Args {
  args: string[];
  wild: Wild[];
  globs: boolean[];
  redirects: NormalCall['redirects'];
}

/** Variables assigned a plain value earlier in the text (`$f = '.env'`); null: not plain. */
type Vars = ReadonlyMap<string, string | null>;

/** The name of a plain variable word (`$p`, `${p}`), lower case; null when not one. */
function variableName(text: string): string | null {
  // `$using:f` in a remote or parallel script block is the caller's `$f` (round 3); `$script:f`
  // and `$global:f` are `$f` too, and `$alias:g` names the alias `g` (round 4).
  const m = /^\$(?:\{([^}]+)\}|((?:\w+:)?\w+))$/i.exec(text.trim());
  if (m === null) return null;
  return (m[1] ?? m[2] ?? '').toLowerCase().replace(SCOPE, '');
}

/** A scope modifier in front of a variable name. */
const SCOPE = /^(?:using|script|global|local|private):/;

/** A variable reference inside an expandable string (`"$cfg\x"`, `"${cfg}x"`). */
const STRING_VARIABLE =
  /\$\{([^}]+)\}|\$(?:(?:using|script|global|local|private):)?((?:env:)?\w+)/gi;

/** Replaces the variables with a plain value inside an expandable string's value (round 3). */
function expandVars(value: string, vars: Vars): string {
  return value.replace(
    STRING_VARIABLE,
    (match, braced: string | undefined, plain: string | undefined) => {
      const known = vars.get((braced ?? plain ?? '').toLowerCase().replace(SCOPE, ''));
      return typeof known === 'string' && !known.startsWith(UNRESOLVED) ? known : match;
    },
  );
}

/**
 * A variable whose value is not plain keeps the text of its assignment behind this mark, so
 * the path checks can still see the names in it (`$k = $HOME + '\.ssh\x'`, round 3). The mark
 * keeps a `$` in the word: it is never resolved, only compared by name.
 */
const UNRESOLVED = '$(';

/** A word's value with a plain variable replaced by the value assigned to it. */
function valueWithVars(node: Node, vars: Vars): string {
  const name = variableName(node.text);
  const value = name === null ? undefined : vars.get(name);
  if (value != null) return value;
  const plain = valueOf(node, vars);
  // An expandable string (`"$f"`, `"$cfg\settings.json"`): its plain variables too.
  return /^\s*(?:"|@")/.test(asciiQuotes(node.text)) && plain.includes('$')
    ? expandVars(plain, vars)
    : plain;
}

/** Parameters whose value is never a wildcard path (`-LiteralPath 'a[1]'`, `-Value '*'`). */
const NO_WILDCARD = /^-(literalpath|lp|pspath|value|message|encoding)$/i;

/** A quoted string with a wildcard: a cmdlet's -Path expands it all the same (round 2). */
function quotedWildcard(n: Node, value: string, previous: string | undefined): boolean {
  if (!/^\s*['"]/.test(asciiQuotes(n.text)) || !/[*?[]/.test(value)) return false;
  return previous === undefined || !NO_WILDCARD.test(previous);
}

/** A hashtable assigned earlier (`$p = @{ Path = 'x'; Force = $true }`), for `@p` (round 3). */
export interface SplatEntry {
  key: string;
  value: string;
  computed: boolean;
}
type Splats = ReadonlyMap<string, SplatEntry[] | null>;

/** One value of a variable that holds several (a list, a loop variable, `$_`), round 4. */
export interface ListItem {
  value: string;
  /** The value stands for the items a listing returns (`$_` after `Get-ChildItem x`). */
  glob: boolean;
}
type Lists = ReadonlyMap<string, ListItem[]>;

/** `$_`, `$PSItem` and their path members (`$_.FullName`). */
const PIPE_ITEM = /^\$(?:_|psitem)(?:\.(?:fullname|name|pspath|path))?$/i;

/**
 * The words of an argument that uses a variable with several values (round 4): `$files` after
 * `$files = '.env', 'x'`, `$f` in `foreach ($f in 'a', 'b')`, `".claude\$_"` in a ForEach-Object
 * block fed a literal list. Each value is its own word; null when the argument has none.
 */
function listVariableWords(n: Node, vars: Vars, lists: Lists): ListItem[] | null {
  if (lists.size === 0) return null;
  const text = asciiQuotes(n.text.trim());
  const name = PIPE_ITEM.test(text) ? '_' : variableName(text);
  const direct = name === null ? undefined : lists.get(name === 'psitem' ? '_' : name);
  if (direct !== undefined) return direct;
  if (!/^@?"/.test(text)) return null;
  const plain = valueOf(n, vars);
  const key = (m: (string | undefined)[]): string => {
    const k = (m[1] || m[2] || '').toLowerCase().replace(SCOPE, '');
    return k === 'psitem' ? '_' : k;
  };
  const used = new Set([...plain.matchAll(STRING_VARIABLE)].map(key).filter((k) => lists.has(k)));
  const [only] = used;
  const items = only === undefined ? undefined : lists.get(only);
  if (used.size !== 1 || only === undefined || items === undefined) return null;
  return items.map((item) => ({
    value: expandVars(
      plain.replace(STRING_VARIABLE, (m: string, braced?: string, bare?: string) =>
        key([m, braced, bare]) === only ? item.value : m,
      ),
      vars,
    ),
    glob: item.glob,
  }));
}

/** `@{ Path = 'x'; Value = "$HOME\y"; Force = $true }`; null when an entry is not plain. */
function hashEntries(text: string, vars: Vars): SplatEntry[] | null {
  // `[ordered]@{ ... }` is a hashtable that keeps its order (round 4).
  const m = /^(?:\[ordered\]\s*)?@\{([\s\S]*)\}$/i.exec(asciiQuotes(text.trim()));
  if (m === null) return null;
  const out: SplatEntry[] = [];
  for (const raw of (m[1] ?? '').split(/;|\r?\n/)) {
    if (raw.trim() === '') continue;
    const e = /^\s*'?([a-z]\w*)'?\s*=\s*([\s\S]*?)\s*$/i.exec(raw);
    if (e === null) return null;
    const right = e[2] ?? '';
    const value = /^\$(true|false)$/i.test(right)
      ? right.toLowerCase()
      : assignedValue(right, vars);
    if (value === null) return null;
    out.push({ key: e[1] ?? '', value, computed: value.includes('$') });
  }
  return out;
}

/**
 * The words of a literal list argument: `'a','b'` and `@('a','b')` are several values, each its
 * own word, like the unquoted `a, b` (round 3); null when the node is one value.
 */
function listWords(n: Node, vars: Vars): { value: string; dynamic: boolean; node: Node }[] | null {
  if (n.type === 'array_literal_expression' && named(n).length > 1) {
    return named(n).map((c) => ({ value: valueWithVars(c, vars), dynamic: isDynamic(c), node: c }));
  }
  const inner = n.type === 'array_literal_expression' ? named(n)[0] : n;
  const array = inner?.type === 'unary_expression' ? named(inner)[0] : inner;
  if (array?.type !== 'array_expression') return null;
  const items = literalItems(array.text);
  return items === null ? null : items.map((value) => ({ value, dynamic: false, node: array }));
}

function argsOf(
  elements: Node | undefined,
  vars: Vars = new Map(),
  cmdlet = false,
  splats: Splats = new Map(),
  lists: Lists = new Map(),
): Args {
  const out: Args = { args: [], wild: [], globs: [], redirects: [] };
  if (elements === undefined) return out;
  let glue = false;
  for (const n of named(elements)) {
    if (n.type === 'command_argument_sep') {
      // `-Recurse:$false` arrives as a parameter, a `:` separator and a value.
      glue = n.text.includes(':') && out.args.length > 0;
      continue;
    }
    if (n.type === 'redirection') {
      const op = named(n).find((c) => c.type.endsWith('redirection_operator'));
      const target = named(n).find((c) => c.type === 'redirected_file_name');
      out.redirects.push({
        op: op?.text ?? '',
        target: target === undefined ? '' : valueWithVars(target, vars).trim(),
        wild: target !== undefined && isDynamic(target),
      });
      glue = false;
      continue;
    }
    if (n.type === 'stop_parsing') {
      // After `--%` the rest goes to the program as it is; only %X% is expanded.
      for (const word of n.text
        .replace(/^--%/, '')
        .split(/\s+/)
        .filter((w) => w !== '')) {
        out.args.push(word);
        out.wild.push(/%[^%\s]+%/.test(word) ? 'any' : null);
        out.globs.push(false);
      }
      continue;
    }
    const splat = /^@(\w+)$/.exec(n.text.trim());
    const entries = splat === null ? undefined : splats.get((splat[1] ?? '').toLowerCase());
    if (!glue && entries != null) {
      for (const e of entries) {
        if (e.value === '$true') {
          out.args.push(`-${e.key}`);
          out.wild.push(null);
          out.globs.push(false);
          continue;
        }
        out.args.push(e.value === '$false' ? `-${e.key}:$false` : `-${e.key}`);
        out.wild.push(null);
        out.globs.push(false);
        if (e.value === '$false') continue;
        out.args.push(e.value);
        out.wild.push(e.computed ? 'pos' : null);
        out.globs.push(false);
      }
      continue;
    }
    const several = glue ? null : listVariableWords(n, vars, lists);
    if (several !== null) {
      for (const item of several) {
        out.args.push(item.value);
        out.wild.push('pos');
        out.globs.push(item.glob);
      }
      continue;
    }
    const list = glue ? null : listWords(n, vars);
    if (list !== null && list.length > 0) {
      const previous = out.args.at(-1);
      for (const item of list) {
        out.args.push(item.value);
        out.wild.push(item.dynamic ? 'pos' : null);
        out.globs.push(cmdlet && quotedWildcard(item.node, item.value, previous));
      }
      continue;
    }
    // `<#x#>main`: a block comment glued to a word is no part of it (round 4).
    const value =
      n.type === 'generic_token'
        ? valueWithVars(n, vars).replace(/<#[\s\S]*?#>/g, '')
        : valueWithVars(n, vars);
    const wild: Wild = /^@\w/.test(n.text) ? 'any' : isDynamic(n) ? 'pos' : null;
    if (glue) {
      const last = out.args.length - 1;
      out.args[last] = `${out.args[last] ?? ''}:${value}`;
      // A computed switch value can turn the switch on or off.
      if (wild !== null && !/^\$(true|false)$/i.test(n.text)) out.wild[last] = 'any';
      glue = false;
      continue;
    }
    const parameter =
      n.type === 'command_parameter' || (n.type === 'generic_token' && DASHES.test(n.text));
    // `–Recurse` (en dash) is `-Recurse`.
    const previous = out.args.at(-1);
    out.args.push(parameter ? n.text.replace(DASHES, '-') : value);
    out.wild.push(wild);
    out.globs.push(
      (n.type === 'generic_token' && /[*?[]/.test(n.text)) ||
        (cmdlet && !parameter && quotedWildcard(n, value, previous)),
    );
  }
  return out;
}

/** PowerShell's own functions `cd..` and `cd\`. */
const CD_FUNCTIONS: Readonly<Record<string, string>> = { 'cd..': '..', 'cd\\': '\\' };

function rawCall(
  cmd: Node,
  depth: number,
  fromPipe: NormalCall['fromPipe'],
  vars: Vars,
  splats: Splats,
  lists: Lists,
): RawCall {
  const children = named(cmd);
  const nameNode = children.find(
    (n) => n.type === 'command_name' || n.type === 'command_name_expr',
  );
  let name = nameNode === undefined ? '' : valueOf(nameNode).trim();
  const cmdlet = programOf(name, 'pwsh').includes('-');
  const { args, wild, globs, redirects } = argsOf(
    children.find((n) => n.type === 'command_elements'),
    vars,
    cmdlet,
    splats,
    lists,
  );
  const cdTarget = CD_FUNCTIONS[name.toLowerCase()];
  if (cdTarget !== undefined) {
    name = 'set-location';
    args.unshift(cdTarget);
    wild.unshift(null);
    globs.unshift(false);
  }
  return {
    shell: 'pwsh',
    name,
    computedName: nameNode === undefined || isDynamic(nameNode),
    args,
    wild,
    globs,
    text: cmd.text,
    fromPipe,
    stdinText: null,
    stdinDynamic: false,
    redirects,
    depth,
  };
}

/**
 * An expression statement with a redirect (`'{}' > x.json`, `$s >> y`) writes like
 * `Write-Output`: a call with no arguments that carries the redirects (code review I2).
 */
function expressionWrite(node: Node, depth: number, vars: Vars): RawCall {
  const { redirects } = argsOf(node, vars);
  return {
    shell: 'pwsh',
    name: 'Write-Output',
    computedName: false,
    args: [],
    wild: [],
    globs: [],
    text: node.text,
    fromPipe: null,
    stdinText: null,
    stdinDynamic: false,
    redirects,
    depth,
  };
}

/** One node to visit, with what its ancestors decided (carried down, never read upward). */
interface Frame {
  node: Node;
  /** Commands this node sits inside (in arguments, a script block, a sub-expression). */
  nesting: number;
  /** Why a location move here may not apply in order; null at statement level. */
  conditional: string | null;
  /** The node is on the statement level of the program. */
  top: boolean;
  /** The end of the pipeline when this node stands right of `&&`; null otherwise. */
  andEnd: number | null;
  /** The previous stage of the pipe this node is a stage of. */
  prev: Node | null;
  /** Why commands here run in a folder of their own (a job's script block); null if not. */
  elsewhere: string | null;
  /** The node does not run in plain order: a background job (`x &`). */
  loose: boolean;
  /** The pipe this node is a stage of: its stages share one place in the sequence (round 3). */
  group: number | null;
  /** Another command uses the output here (see `NormalCall.captured`, security review). */
  captured: boolean;
}

/** Nodes whose commands' output is used: `(...)`, `$(...)`, `@(...)`, `$x = ...`. */
const CAPTURING = new Set([
  'parenthesized_expression',
  'sub_expression',
  'array_expression',
  'assignment_expression',
]);

/** Commands whose script block runs in a folder of its own (`-WorkingDirectory`, 5.1 jobs). */
const JOBS = new Set(['start-job', 'sajb', 'start-threadjob']);

/** The frames of a node's children, in source order. */
function childFrames(f: Frame): Frame[] {
  const n = f.node;
  const base = {
    nesting: f.nesting,
    top: f.top,
    andEnd: f.andEnd,
    prev: null,
    elsewhere: f.elsewhere,
    loose: f.loose,
    group: f.group,
    captured: f.captured,
  };
  switch (n.type) {
    case 'program':
      return named(n).map((c) => ({ ...base, node: c, conditional: null, top: true }));
    case 'statement_list': {
      const items = named(n);
      return items.map((c, i) => ({
        ...base,
        node: c,
        conditional: f.top ? f.conditional : (f.conditional ?? 'a cd inside a block'),
        // `Remove-Item x &` runs as a job, at the same time as what follows it (round 2).
        loose: f.loose || items[i + 1]?.type === 'background_operator',
      }));
    }
    case 'pipeline': {
      const out: Frame[] = [];
      let afterOr = false;
      let afterAnd = false;
      for (const c of n.children) {
        if (c.type === 'pipeline_chain_tail') {
          if (c.text.includes('||')) afterOr = true;
          if (c.text.includes('&&')) afterAnd = true;
          continue;
        }
        if (!c.isNamed) continue;
        out.push({
          ...base,
          node: c,
          conditional: afterOr ? (f.conditional ?? 'a cd right of ||') : f.conditional,
          andEnd: afterAnd ? n.endIndex : null,
        });
      }
      return out;
    }
    case 'pipeline_chain': {
      const stages = named(n).filter((c) => c.type !== 'comment');
      const piped = stages.filter((c) => c.type === 'command').length > 1;
      return stages.map((c, i) => ({
        ...base,
        node: c,
        conditional: f.conditional ?? (piped ? 'a cd inside a pipeline' : null),
        prev: stages[i - 1] ?? null,
        group: piped ? (f.group ?? n.id) : f.group,
        // Every stage but the last feeds the next one.
        captured: f.captured || i < stages.length - 1,
      }));
    }
    case 'command': {
      const name = named(n).find((c) => c.type === 'command_name');
      const job = name !== undefined && JOBS.has(valueOf(name).trim().toLowerCase());
      return named(n).map((c) => ({
        node: c,
        nesting: f.nesting + 1,
        conditional: 'a cd inside an expression',
        top: false,
        andEnd: null,
        prev: null,
        elsewhere: job ? 'a job runs in a folder of its own' : f.elsewhere,
        loose: f.loose,
        group: null,
        captured: f.captured,
      }));
    }
    default:
      return named(n).map((c) => ({
        ...base,
        node: c,
        conditional: f.conditional ?? 'a cd inside a block',
        top: false,
        andEnd: null,
        captured: f.captured || CAPTURING.has(n.type),
      }));
  }
}

/** What the previous stage of a pipe gives this command. */
function fromPipeOf(
  prev: Node | null,
  emitted: Map<number, NormalCall | null>,
  vars: Vars,
): NormalCall['fromPipe'] {
  if (prev === null) return null;
  if (prev.type === 'command') return emitted.get(prev.id) ?? { literalText: null };
  // A variable with a plain value is that value (`$sql | sqlite3 x`, round 3).
  const name = variableName(prev.text);
  const value = name === null ? undefined : vars.get(name);
  if (typeof value === 'string' && !value.startsWith(UNRESOLVED)) return { literalText: value };
  // An expression at the start of a pipe, such as a string piped into iex.
  return { literalText: isDynamic(prev) ? null : valueOf(prev) };
}

/**
 * Script text built and run at run time: `[scriptblock]::Create` (also by its full type name),
 * `.InvokeScript`, `.NewScriptBlock`, and a PowerShell instance (`[powershell]::Create()`,
 * `.AddScript`, `.AddCommand`) (round 2).
 */
const BUILT_SCRIPT =
  /\[(?:system\.management\.automation\.)?(?:scriptblock|powershell)\]::create\s*\(|\.(?:InvokeScript|NewScriptBlock|AddScript|AddCommand)\s*\(/i;

/**
 * PowerShell 7 forms the grammar does not know, rewritten to ones it does with the same
 * commands in them: `1MB` (a number), `??` and `??=`, the ternary `? :` and switch clauses on
 * one line. Used only when the text does not parse and the rewrite does.
 */
function tolerantText(text: string): string {
  return (
    text
      .replace(/(?<=[\s(=,<>+*/-])(\d+(?:\.\d+)?)(?:kb|mb|gb|tb|pb)\b(?![\\/.:-])/gi, '$1')
      // `${x}?.y`, `$x?[0]`: PowerShell 7's null-conditional member and index access (round 3).
      .replace(/(?<=[}\])]|\$\w+)\?(?=\.\w|\[)/g, '')
      .replace(/\?\?=/g, '=')
      .replace(/\s\?\?\s/g, ' -or ')
      .replace(/\s\?\s(?=[\s\S]*\s:\s)/g, ' -and ')
      .replace(/(?<=-and [^:]*?)\s:\s/g, ' -and ')
      .replace(
        /\}[ \t]+(?=(?!(?:else|elseif|catch|finally|until|while)\b)(?:default|'[^'\n]*'|"[^"\n]*"|[\w.]+)\s*\{)/gi,
        '}\n',
      )
      // `Get-ChildItem $PWD\src`, `> $env:TEMP\x.log`: a bare word that starts with a variable
      // is an expandable string, like the quoted form (round 2).
      .replace(/(?<=[\s=,(>])(\$(?:\{[^}\s]+\}|(?:env:)?\w+)[\\/][^\s;|)'"`]*)/gi, '"$1"')
  );
}

/** The parse tree, and the text it was parsed from (a tolerated rewrite when that parses). */
function parseTolerant(parser: TreeParser, text: string): { tree: Tree | null; text: string } {
  const tree = parser.parse(text);
  if (tree === null || !tree.rootNode.hasError) return { tree, text };
  const alt = tolerantText(text);
  if (alt === text) return { tree, text };
  const second = parser.parse(alt);
  if (second === null || second.rootNode.hasError) {
    second?.delete();
    return { tree, text };
  }
  tree.delete();
  return { tree: second, text: alt };
}

/**
 * `[IO.File]::WriteAllText(...)`, `[System.IO.Directory]::Move(...)`: .NET file calls. Also the
 * short name after `using namespace System.IO` (`[File]::...`), stream and info classes
 * (`[IO.StreamWriter]::new(...)`) and `.MoveTo(...)` / `.CopyTo(...)` on any item (round 2).
 */
const DOTNET_FILE =
  /\[(?:(?:system\.)?io\.)?(?:compression\.)?(file|directory|streamwriter|streamreader|filestream|fileinfo|directoryinfo|zipfile)\]::(\w+)\s*\(|\.(moveto|copyto)\s*\(/gi;
/** One argument of a .NET call: a string, or anything else up to `,` or `)` at depth 0. */
const DOTNET_ARG =
  /\s*('(?:[^']|'')*'|"(?:[^"`]|`.)*"|[^,()'"]*(?:\([^()]*\)[^,()'"]*)*)\s*(,|\))/y;

/** The .NET file calls of a text as raw calls named `[io.file]::<method>` (lower case). */
function dotnetFileCalls(text: string, depth: number, vars: Vars): RawCall[] {
  const out: RawCall[] = [];
  for (const m of text.matchAll(DOTNET_FILE)) {
    const args: string[] = [];
    const wild: Wild[] = [];
    let at = m.index + m[0].length;
    for (;;) {
      DOTNET_ARG.lastIndex = at;
      const arg = DOTNET_ARG.exec(text);
      if (arg === null) break;
      const word = (arg[1] ?? '').trim();
      if (word !== '') {
        if (/^'.*'$/s.test(word)) {
          args.push(word.slice(1, -1).replace(/''/g, "'"));
          wild.push(null);
        } else if (/^".*"$/s.test(word)) {
          args.push(word.slice(1, -1).replace(/`(.)/gs, '$1'));
          wild.push(word.includes('$') ? 'pos' : null);
        } else {
          const name = variableName(word);
          args.push((name === null ? undefined : vars.get(name)) ?? word);
          wild.push('pos');
        }
      }
      at = DOTNET_ARG.lastIndex;
      if (arg[2] === ')') break;
    }
    const member = m[3];
    out.push({
      shell: 'pwsh',
      name:
        member === undefined
          ? `[io.${(m[1] ?? '').toLowerCase()}]::${(m[2] ?? '').toLowerCase()}`
          : `[io.fileinfo]::${member.toLowerCase()}`,
      computedName: false,
      args,
      wild,
      globs: args.map(() => false),
      text: m[0],
      fromPipe: null,
      stdinText: null,
      stdinDynamic: false,
      redirects: [],
      depth,
    });
  }
  return out;
}

/** One item of a `+` concatenation: a string or a variable. */
const CONCAT_ITEM = /\s*('(?:[^']|'')*'|"(?:[^"`]|`.)*"|\$\{[^}]+\}|\$(?:env:)?\w+)\s*(\+|$)/y;

/** `$HOME + '\.ssh\id_rsa'` as `$HOME\.ssh\id_rsa`; null when an item is not simple (round 3). */
function concatValue(text: string, vars: Vars): string | null {
  const parts: string[] = [];
  let at = 0;
  while (at < text.length) {
    CONCAT_ITEM.lastIndex = at;
    const m = CONCAT_ITEM.exec(text);
    if (m === null) return null;
    parts.push(assignedValue(m[1] ?? '', vars) ?? m[1] ?? '');
    at = CONCAT_ITEM.lastIndex;
    if (m[2] === '') break;
  }
  return parts.length < 2 || at < text.length ? null : parts.join('');
}

/** One item of a `-f` argument list: a string or a variable. */
const FORMAT_ITEM = /\s*('(?:[^']|'')*'|"(?:[^"`]|`.)*"|\$\{[^}]+\}|\$(?:\w+:)?\w+)\s*(,|$)/y;

/** `'{0}\.ssh\id_rsa' -f $HOME` as `$HOME\.ssh\id_rsa`; null when not that (round 4). */
function formatValue(text: string, vars: Vars): string | null {
  const m = /^('(?:[^']|'')*'|"(?:[^"`]|`.)*")\s+-f\s+([\s\S]+)$/i.exec(text.trim());
  const format = m === null ? null : assignedValue(m[1] ?? '', vars);
  if (m === null || format === null) return null;
  const body = m[2] ?? '';
  const items: string[] = [];
  let at = 0;
  while (at < body.length) {
    FORMAT_ITEM.lastIndex = at;
    const item = FORMAT_ITEM.exec(body);
    const value = item === null ? null : assignedValue(item[1] ?? '', vars);
    if (item === null || value === null) return null;
    items.push(value);
    at = FORMAT_ITEM.lastIndex;
    if (item[2] === '') break;
  }
  if (at < body.length) return null;
  const slots = [...format.matchAll(/\{(\d+)(?:[,:][^}]*)?\}/g)];
  if (slots.some((m) => items[Number(m[1])] === undefined)) return null;
  return format.replace(/\{(\d+)(?:[,:][^}]*)?\}/g, (_m, n: string) => items[Number(n)] ?? '');
}

/** The plain value of an assignment's right side (`'.env'`, `Join-Path a b`); null if not. */
function assignedValue(text: string, vars: Vars = new Map()): string | null {
  const t = asciiQuotes(text.trim());
  if (/^'(?:[^']|'')*'$/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^"(?:[^"`]|`.)*"$/s.test(t)) {
    return expandVars(unicodeEscapes(t.slice(1, -1)).replace(/`(.)/gs, '$1'), vars);
  }
  const name = variableName(t);
  if (name !== null) {
    const known = vars.get(name);
    if (known != null) return known;
    // `$HOME`, `$env:APPDATA`: the path checks expand the known ones.
    return vars.has(name) ? null : t;
  }
  if (/^join-path\s/i.test(t)) return joinPathValue(`(${t})`);
  return joinPathValue(t) ?? combineValue(t.startsWith('(') ? t : `(${t})`) ?? concatValue(t, vars);
}

/**
 * `$f = '.env'`: records the plain value of a variable for the words that use it later. A
 * variable assigned twice, or with `+=`, is not plain (round 2). A word that uses it stays
 * computed; only its text is the value.
 */
function recordAssignment(
  ctx: ReadContext,
  node: Node,
  vars: Map<string, string | null>,
  seen: Set<string>,
  splats: Map<string, SplatEntry[] | null>,
  lists: Map<string, ListItem[]>,
): void {
  const children = named(node);
  const left = children[0];
  const op = children.find(
    (c) => c.type === 'assignement_operator' || c.type === 'assignment_operator',
  );
  const right = children.at(-1);
  if (left === undefined || right === undefined || left === right) return;
  // `[string]$f = '.env'`: a type constraint in front of the variable (round 3).
  const name = variableName(left.text.replace(/^\s*(?:\[[^\]]+\]\s*)+/, ''));
  if (name === null) return;
  const plain = op?.text.trim() === '=' && !seen.has(name);
  if (name.startsWith('alias:')) {
    // `${alias:g} = 'git'` defines the alias `g` (round 4).
    ctx.aliases.pwsh.set(
      name.slice('alias:'.length),
      plain ? assignedValue(right.text, vars) : null,
    );
    return;
  }
  seen.add(name);
  // `$files = '.env', 'x'`, `$files = @('a', 'b')`: one word per item where it is used (round 4).
  const items = plain
    ? (literalItems(`@(${right.text.trim()})`) ?? literalItems(right.text))
    : null;
  if (items !== null && items.length > 1) {
    lists.set(
      name,
      items.map((value) => ({ value, glob: false })),
    );
  } else lists.delete(name);
  splats.set(name, plain ? hashEntries(right.text, vars) : null);
  const value = plain ? assignedValue(right.text, vars) : null;
  // Not plain: the assignment's text, marked, so its names are still checked (round 3).
  vars.set(name, value ?? `${UNRESOLVED}${right.text.replace(/\$/g, '')})`);
}

/** `${C:\x\.env}` reads a file; `${C:\x\y} = ...` writes it (the variable provider, round 2). */
const PROVIDER_VARIABLE = /\$\{([a-z]:[\\/][^}]*)\}(\s*=(?!=))?/gi;

function providerCalls(text: string, depth: number): RawCall[] {
  return [...text.matchAll(PROVIDER_VARIABLE)].map((m) => ({
    shell: 'pwsh' as const,
    name: m[2] === undefined ? 'get-content' : 'set-content',
    computedName: false,
    args: [m[1] ?? ''],
    wild: [null],
    globs: [false],
    text: m[0],
    fromPipe: null,
    stdinText: null,
    stdinDynamic: false,
    redirects: [],
    depth,
  }));
}

/** `$PSDefaultParameterValues['Remove-Item:Recurse'] = $true`: a parameter every later call of
 * that command gets (round 2). */
const DEFAULT_PARAMETER =
  /\$PSDefaultParameterValues\s*\[\s*(['"])([^'":]+):([^'"]+)\1\s*\]\s*=\s*([^;\r\n]*)/gi;

interface DefaultParameter {
  command: RegExp;
  word: string;
}

function defaultParameters(ctx: ReadContext, text: string): DefaultParameter[] {
  const out: DefaultParameter[] = [];
  let forms = 0;
  for (const m of text.matchAll(DEFAULT_PARAMETER)) {
    forms++;
    const value = (m[4] ?? '').trim();
    if (/^(\$false|0)$/i.test(value)) continue;
    const pattern = (m[2] ?? '')
      .trim()
      .toLowerCase()
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    const param = (m[3] ?? '').trim();
    out.push({
      command: new RegExp(`^${pattern}$`),
      word: /^\$true$/i.test(value) ? `-${param}` : `-${param}:${value}`,
    });
  }
  const mentions = text.match(/\$PSDefaultParameterValues\b/gi)?.length ?? 0;
  if (mentions > forms) {
    ctx.report('computed-text', 'sets default parameters the check does not read', text);
  }
  return out;
}

/** Adds the default parameters of the text to a call of a command they name. */
function withDefaults(raw: RawCall, defaults: readonly DefaultParameter[]): RawCall {
  const program = programOf(raw.name, 'pwsh');
  const extra = defaults.filter((d) => d.command.test(program)).map((d) => d.word);
  if (extra.length === 0) return raw;
  return {
    ...raw,
    args: [...raw.args, ...extra],
    wild: [...raw.wild, ...extra.map((w): Wild => (w.includes(':') ? 'any' : null))],
    globs: [...raw.globs, ...extra.map(() => false)],
  };
}

/** `& { ... }` or `. { ... }`: a command whose name is a literal script block. */
function literalBlockCall(cmd: Node): boolean {
  const name = named(cmd).find((n) => n.type === 'command_name_expr');
  const only = name === undefined ? [] : named(name);
  return only.length === 1 && only[0]?.type === 'script_block_expression';
}

/** `$ExecutionContext.SessionState.Path.SetLocation('x')`: a location move (round 3). */
const ENGINE_LOCATION =
  /^\$executioncontext\.sessionstate\.path\.(setlocation|pushcurrentlocation|poplocation)\s*\(\s*([\s\S]*?)\s*\)$/i;

function engineLocation(node: Node, depth: number, vars: Vars): RawCall | null {
  const m = ENGINE_LOCATION.exec(asciiQuotes(node.text.trim()));
  if (m === null) return null;
  const method = (m[1] ?? '').toLowerCase();
  const arg = m[2] ?? '';
  const literal = /^'(?:[^']|'')*'$/.test(arg) || /^"[^"$`]*"$/.test(arg);
  const name =
    method === 'setlocation'
      ? 'set-location'
      : method === 'poplocation'
        ? 'pop-location'
        : 'push-location';
  // PushCurrentLocation pushes the current folder and moves nowhere.
  const args = method === 'setlocation' ? [literal ? (assignedValue(arg, vars) ?? arg) : arg] : [];
  return {
    shell: 'pwsh',
    name,
    computedName: false,
    args: method === 'pushcurrentlocation' ? ['.'] : args,
    wild:
      method === 'setlocation'
        ? [literal ? null : 'pos']
        : method === 'pushcurrentlocation'
          ? [null]
          : [],
    globs: method === 'poplocation' ? [] : [false],
    text: node.text,
    fromPipe: null,
    stdinText: null,
    stdinDynamic: false,
    redirects: [],
    depth,
  };
}

/** The literal strings of a .NET argument list; null when one is not a plain string. */
function literalArguments(text: string, at: number, vars: Vars): string[] | null {
  const out: string[] = [];
  let i = at;
  for (;;) {
    DOTNET_ARG.lastIndex = i;
    const arg = DOTNET_ARG.exec(text);
    if (arg === null) return null;
    const word = (arg[1] ?? '').trim();
    if (word !== '') {
      if (/^\d+$|^\$(true|false)$/i.test(word)) out.push(word);
      else {
        const value = assignedValue(word, vars);
        if (value === null || value.includes('$')) return null;
        out.push(value);
      }
    }
    i = DOTNET_ARG.lastIndex;
    if (arg[2] === ')') return out;
  }
}

/** `[Diagnostics.Process]::Start('gh', 'pr create')`: a program and its argument line. */
const PROCESS_START = /\[(?:system\.)?diagnostics\.process\]::start\s*\(/gi;
/** `(New-Object -ComObject WScript.Shell).Run('cmd line')`, `.Exec(...)`, `.ShellExecute(f, a)`. */
const COM_RUN = /\.(run|exec|shellexecute)\s*\(/gi;
const COM_SHELL = /wscript\.shell|shell\.application/i;

/**
 * Processes started through .NET or COM (round 3): the command line is read as cmd.exe text;
 * one that is built at run time is unreadable.
 */
function processStarts(ctx: ReadContext, text: string, item: PendingText, vars: Vars): void {
  const starts: { args: string[] | null; line: (a: string[]) => string }[] = [];
  for (const m of text.matchAll(PROCESS_START)) {
    starts.push({
      args: literalArguments(text, m.index + m[0].length, vars),
      line: (a) => `"${a[0] ?? ''}" ${a[1] ?? ''}`.trim(),
    });
  }
  if (COM_SHELL.test(text)) {
    for (const m of text.matchAll(COM_RUN)) {
      const execute = (m[1] ?? '').toLowerCase() === 'shellexecute';
      starts.push({
        args: literalArguments(text, m.index + m[0].length, vars),
        line: (a) => (execute ? `"${a[0] ?? ''}" ${a[1] ?? ''}`.trim() : (a[0] ?? '')),
      });
    }
  }
  const cwd: CwdState = {
    cwd: unknownCwd('a process started through .NET runs in the process folder'),
    stack: [],
    moves: 0,
  };
  for (const start of starts) {
    if (start.args === null || start.args.length === 0) {
      ctx.report('computed-text', 'starts a process built at run time', text);
      continue;
    }
    ctx.nested(start.line(start.args), 'cmd', item.depth + 1, cwd, item.wrappers);
  }
}

/** Programs that list a folder: `$_` after them is each item they list. */
const LISTINGS = new Set(LISTING_PROGRAMS);
/** Get-ChildItem parameters with a value. */
const LISTING_VALUES = ['path', 'literalpath', 'lp', 'filter', 'include', 'exclude', 'depth'];

/**
 * The items a listing gives, as one glob word (round 4): `Get-ChildItem -Filter '.env*'` gives
 * `.\.env*`, `gci src` gives `src\*`; null when a word is computed.
 */
function listingItems(call: NormalCall): ListItem[] | null {
  if (!LISTINGS.has(call.program)) return null;
  let path: string | null = null;
  let filter: string | null = null;
  for (let i = 0; i < call.args.length; i++) {
    if (call.wild[i] != null) return null;
    const a = call.args[i] ?? '';
    const m = /^-([a-z]+)(?::([\s\S]*))?$/i.exec(a);
    if (m === null) {
      if (path === null) path = a;
      else filter ??= a;
      continue;
    }
    const param = (m[1] ?? '').toLowerCase();
    const takes = LISTING_VALUES.find((v) => v.startsWith(param));
    if (takes === undefined) continue;
    const value = m[2] ?? call.args[++i] ?? '';
    if (m[2] === undefined && call.wild[i] != null) return null;
    if (takes === 'path' || takes === 'literalpath' || takes === 'lp') path = value;
    else if (takes === 'filter' || takes === 'include') filter = value.split(',')[0] ?? value;
  }
  const base = (path ?? '.').split(',')[0] ?? '.';
  const value = filter === null ? (/[*?[]/.test(base) ? base : `${base}\\*`) : `${base}\\${filter}`;
  return [{ value, glob: true }];
}

/** The items the previous stage of a pipe gives a ForEach-Object block; null: not known. */
function pipeItems(
  prev: Node | null,
  emitted: Map<number, NormalCall | null>,
  vars: Vars,
  lists: Lists,
): ListItem[] | null {
  if (prev === null) return null;
  if (prev.type === 'command') {
    const call = emitted.get(prev.id);
    return call == null ? null : listingItems(call);
  }
  return literalValues(prev, vars, lists);
}

/** The values of a list expression (`'a', 'b'`, `@('a')`, `$files`); null: not literal. */
function literalValues(node: Node, vars: Vars, lists: Lists): ListItem[] | null {
  const text = node.text.trim();
  const name = variableName(text);
  if (name !== null) {
    const listed = lists.get(name);
    if (listed !== undefined) return listed;
    const value = vars.get(name);
    return typeof value === 'string' && !value.startsWith(UNRESOLVED)
      ? [{ value, glob: false }]
      : null;
  }
  const items = literalItems(`@(${text})`) ?? literalItems(text);
  return items === null ? null : items.map((value) => ({ value, glob: false }));
}

/** Sets `$_` and `$PSItem` for the block of the ForEach-Object call being read. */
function bindPipeItem(lists: Map<string, ListItem[]>, items: ListItem[] | null): void {
  if (items === null || items.length === 0) lists.delete('_');
  else lists.set('_', items);
}

/** `foreach ($f in '.env', 'x') { ... }`: the loop variable takes each literal value (round 4). */
function bindLoopVariable(node: Node, vars: Vars, lists: Map<string, ListItem[]>): void {
  const [variable, collection] = named(node);
  const name = variable?.type === 'variable' ? variableName(variable.text) : null;
  if (name === null) return;
  const items = collection === undefined ? null : literalValues(collection, vars, lists);
  if (items === null || items.length === 0) lists.delete(name);
  else lists.set(name, items);
}

/**
 * Walks the tree once, top down, with an explicit stack: `.parent` and sibling lookups cost
 * O(depth) each in web-tree-sitter, which made deep nesting quadratic.
 */
export function readPowerShell(ctx: ReadContext, item: PendingText, parser: TreeParser): void {
  const { tree, text } = parseTolerant(parser, asciiQuotes(item.text));
  if (tree === null) {
    ctx.report('parse-error', 'does not parse as PowerShell', item.text);
    return;
  }
  if (tree.rootNode.hasError) ctx.report('parse-error', 'does not parse as PowerShell', item.text);
  const { maxDepth } = ctx.deps.settings;
  const emitted = new Map<number, NormalCall | null>();
  const vars = new Map<string, string | null>();
  const splats = new Map<string, SplatEntry[] | null>();
  const lists = new Map<string, ListItem[]>();
  const assigned = new Set<string>();
  const defaults = defaultParameters(ctx, text);
  // End of the `&&` chain a location move ran in; after it the move may not have run.
  let movedUntil: number | null = null;
  const root: Frame = {
    node: tree.rootNode,
    nesting: 0,
    conditional: null,
    top: true,
    andEnd: null,
    prev: null,
    elsewhere: null,
    loose: false,
    group: null,
    captured: false,
  };
  const stack: Frame[] = [root];
  const groups = new Map<number, number>();
  /** The cwd of a command in a job's script block: unknown, and its moves stay inside. */
  const scopeOf = (f: Frame): Scope => {
    const cwd: CwdState =
      f.elsewhere === null ? item.cwd : { cwd: unknownCwd(f.elsewhere), stack: [], moves: 0 };
    const sequential = f.top && f.nesting === 0 && !f.loose && f.elsewhere === null;
    let seqGroup: number | undefined;
    if (sequential && f.group !== null && ctx.atRoot) {
      seqGroup = groups.get(f.group) ?? ctx.nextSeq();
      groups.set(f.group, seqGroup);
    }
    return {
      cwd,
      conditional: f.conditional,
      wrappers: item.wrappers,
      sequential,
      ...(seqGroup === undefined ? {} : { seqGroup }),
      ...(f.captured ? { captured: true } : {}),
    };
  };
  for (let f = stack.pop(); f !== undefined; f = stack.pop()) {
    const cmd = f.node;
    if (cmd.type === 'command') {
      if (movedUntil !== null && cmd.startIndex >= movedUntil) {
        loseCwd(item.cwd, 'a cd right of &&');
        movedUntil = null;
      }
      const depth = item.depth + f.nesting;
      if (depth > maxDepth) {
        ctx.report('too-deep', `nested deeper than ${String(maxDepth)} levels`, cmd.text);
        continue;
      }
      const raw = withDefaults(
        rawCall(cmd, depth, fromPipeOf(f.prev, emitted, vars), vars, splats, lists),
        defaults,
      );
      if (programOf(raw.name, 'pwsh') === 'foreach-object') {
        bindPipeItem(lists, pipeItems(f.prev, emitted, vars, lists));
      }
      const scope = scopeOf(f);
      const moves = item.cwd.moves;
      // `& { ... }`, `. { ... }`: a literal script block runs its commands, which are read as
      // calls of their own (round 3).
      if (!literalBlockCall(cmd)) emitted.set(cmd.id, emitCall(ctx, raw, scope));
      if (item.cwd.moves !== moves && f.andEnd !== null) movedUntil = f.andEnd;
      // `. ./script.ps1` runs a script in this scope; it may move the cwd.
      if (named(cmd).some((c) => c.type === 'command_invokation_operator' && c.text === '.')) {
        loseCwd(item.cwd, 'a dot-sourced script may change the folder');
      }
    }
    if (cmd.type === 'redirections') {
      const depth = item.depth + f.nesting;
      emitCall(ctx, expressionWrite(cmd, depth, vars), scopeOf(f));
    }
    if (cmd.type === 'assignment_expression') {
      recordAssignment(ctx, cmd, vars, assigned, splats, lists);
    }
    if (cmd.type === 'foreach_statement') bindLoopVariable(cmd, vars, lists);
    if (cmd.type === 'invokation_expression') {
      const move = engineLocation(cmd, item.depth + f.nesting, vars);
      if (move !== null) emitCall(ctx, move, scopeOf(f));
    }
    const children = childFrames(f);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as Frame);
  }
  if (movedUntil !== null) loseCwd(item.cwd, 'a cd right of &&');
  // .NET file calls are expressions, not commands; they run in the process's own folder,
  // which PowerShell does not move with Set-Location.
  for (const raw of [
    ...dotnetFileCalls(text, item.depth + 1, vars),
    ...providerCalls(text, item.depth + 1),
  ]) {
    const cwd: CwdState = {
      cwd: unknownCwd('.NET resolves a relative path against the process folder'),
      stack: [],
      moves: 0,
    };
    emitCall(ctx, raw, { cwd, conditional: null, wrappers: item.wrappers });
  }
  processStarts(ctx, text, item, vars);
  if (BUILT_SCRIPT.test(item.text)) {
    ctx.report('computed-text', 'builds a script block at run time', item.text);
  }
  tree.delete();
}
