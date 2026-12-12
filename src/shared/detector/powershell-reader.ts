// PowerShell reader: walks the tree-sitter-powershell tree (ported from the spike) and hands
// every command to the normaliser. Location moves count only at statement level; a move inside
// a branch, loop, script block, function, pipeline, sub-expression or right of `||` makes the
// cwd unknown for everything after it. PowerShell reads typographic quotes and dashes like
// ASCII ones, so the reader does too; `@(...)` lists of literals, here-strings and
// `(Join-Path a b)` are read as their values (round 1).
import type { Node, Parser, Tree } from 'web-tree-sitter';
import { loseCwd, unknownCwd, type CwdState } from './cwd';
import { emitCall, programOf, type RawCall, type Scope } from './normalise';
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
  const m = /^@\(\s*([\s\S]*?)\s*\)$/.exec(asciiQuotes(text));
  if (m === null) return null;
  const body = m[1] ?? '';
  if (body === '') return '';
  const items: string[] = [];
  let at = 0;
  for (;;) {
    LIST_ITEM.lastIndex = at;
    const item = LIST_ITEM.exec(body);
    if (item === null) return null;
    items.push(item[1] !== undefined ? item[1].replace(/''/g, "'") : (item[2] ?? item[3] ?? ''));
    at = LIST_ITEM.lastIndex;
    const sep = /^\s*(,|;|\r?\n)\s*/.exec(body.slice(at));
    if (sep === null) return at === body.length ? items.join(',') : null;
    at += sep[0].length;
  }
}

/** `(Join-Path $HOME '.claude\settings.json')` as `$HOME\.claude\settings.json`; null if not. */
function joinPathValue(text: string): string | null {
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
    parts.push(t[1] !== undefined ? t[1].replace(/''/g, "'") : (t[2] ?? word ?? ''));
  }
  return parts.length < 2 ? null : parts.join('\\');
}

/** One simple item of a .NET argument list: a string or a variable. */
const NET_ITEM = /\s*('(?:[^']|'')*'|"(?:[^"`$]|`.)*"|\$(?:env:)?\w+)\s*(,|$)/y;

/** `([IO.Path]::Combine($HOME, '.claude', 'x'))` as `$HOME\.claude\x`; null if not that. */
function combineValue(text: string): string | null {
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
    else if (word.startsWith('"')) parts.push(word.slice(1, -1).replace(/`(.)/gs, '$1'));
    else parts.push(word);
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

/** The value of a word: quotes and escapes removed. */
function valueOf(node: Node): string {
  const children = named(node);
  if (node.type === 'array_literal_expression') return children.map(valueOf).join(',');
  if (
    (node.type === 'unary_expression' || node.type === 'string_literal') &&
    children.length === 1
  ) {
    return valueOf(children[0] as Node);
  }
  if (node.type === 'array_expression') return literalList(node.text) ?? node.text;
  if (node.type === 'parenthesized_expression') {
    return joinPathValue(node.text) ?? combineValue(node.text) ?? node.text;
  }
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
  const m = /^\$(?:\{([^}]+)\}|((?:env:)?\w+))$/i.exec(text.trim());
  return m === null ? null : (m[1] ?? m[2] ?? '').toLowerCase();
}

/** A word's value with a plain variable replaced by the value assigned to it. */
function valueWithVars(node: Node, vars: Vars): string {
  const name = variableName(node.text);
  const value = name === null ? undefined : vars.get(name);
  return value ?? valueOf(node);
}

/** Parameters whose value is never a wildcard path (`-LiteralPath 'a[1]'`, `-Value '*'`). */
const NO_WILDCARD = /^-(literalpath|lp|pspath|value|message|encoding)$/i;

/** A quoted string with a wildcard: a cmdlet's -Path expands it all the same (round 2). */
function quotedWildcard(n: Node, value: string, previous: string | undefined): boolean {
  if (!/^\s*['"]/.test(asciiQuotes(n.text)) || !/[*?[]/.test(value)) return false;
  return previous === undefined || !NO_WILDCARD.test(previous);
}

function argsOf(elements: Node | undefined, vars: Vars = new Map(), cmdlet = false): Args {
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
    const value = valueWithVars(n, vars);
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

function rawCall(cmd: Node, depth: number, fromPipe: NormalCall['fromPipe'], vars: Vars): RawCall {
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
  /** The node does not run in plain order: a stage of a pipe, or a background job (`x &`). */
  loose: boolean;
}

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
        loose: f.loose || piped,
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
      }));
    }
    default:
      return named(n).map((c) => ({
        ...base,
        node: c,
        conditional: f.conditional ?? 'a cd inside a block',
        top: false,
        andEnd: null,
      }));
  }
}

/** What the previous stage of a pipe gives this command. */
function fromPipeOf(
  prev: Node | null,
  emitted: Map<number, NormalCall | null>,
): NormalCall['fromPipe'] {
  if (prev === null) return null;
  if (prev.type === 'command') return emitted.get(prev.id) ?? { literalText: null };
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
  /\[(?:(?:system\.)?io\.)?(file|directory|streamwriter|streamreader|filestream|fileinfo|directoryinfo)\]::(\w+)\s*\(|\.(moveto|copyto)\s*\(/gi;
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

/** The plain value of an assignment's right side (`'.env'`, `Join-Path a b`); null if not. */
function assignedValue(text: string): string | null {
  const t = asciiQuotes(text.trim());
  if (/^'(?:[^']|'')*'$/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^"(?:[^"`]|`.)*"$/s.test(t)) return unicodeEscapes(t.slice(1, -1)).replace(/`(.)/gs, '$1');
  if (/^join-path\s/i.test(t)) return joinPathValue(`(${t})`);
  return joinPathValue(t) ?? combineValue(t.startsWith('(') ? t : `(${t})`);
}

/**
 * `$f = '.env'`: records the plain value of a variable for the words that use it later. A
 * variable assigned twice, or with `+=`, is not plain (round 2). A word that uses it stays
 * computed; only its text is the value.
 */
function recordAssignment(node: Node, vars: Map<string, string | null>, seen: Set<string>): void {
  const children = named(node);
  const left = children[0];
  const op = children.find(
    (c) => c.type === 'assignement_operator' || c.type === 'assignment_operator',
  );
  const right = children.at(-1);
  if (left === undefined || right === undefined || left === right) return;
  const name = variableName(left.text);
  if (name === null) return;
  const plain = op?.text.trim() === '=' && !seen.has(name);
  seen.add(name);
  vars.set(name, plain ? assignedValue(right.text) : null);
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
  };
  const stack: Frame[] = [root];
  /** The cwd of a command in a job's script block: unknown, and its moves stay inside. */
  const scopeOf = (f: Frame): Scope => {
    const cwd: CwdState =
      f.elsewhere === null ? item.cwd : { cwd: unknownCwd(f.elsewhere), stack: [], moves: 0 };
    const sequential = f.top && f.nesting === 0 && !f.loose && f.elsewhere === null;
    return { cwd, conditional: f.conditional, wrappers: item.wrappers, sequential };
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
      const raw = withDefaults(rawCall(cmd, depth, fromPipeOf(f.prev, emitted), vars), defaults);
      const scope = scopeOf(f);
      const moves = item.cwd.moves;
      emitted.set(cmd.id, emitCall(ctx, raw, scope));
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
    if (cmd.type === 'assignment_expression') recordAssignment(cmd, vars, assigned);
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
  if (BUILT_SCRIPT.test(item.text)) {
    ctx.report('computed-text', 'builds a script block at run time', item.text);
  }
  tree.delete();
}
