// PowerShell reader: walks the tree-sitter-powershell tree (ported from the spike) and hands
// every command to the normaliser. Location moves count only at statement level; a move inside
// a branch, loop, script block, function, pipeline, sub-expression or right of `||` makes the
// cwd unknown for everything after it. PowerShell reads typographic quotes and dashes like
// ASCII ones, so the reader does too; `@(...)` lists of literals, here-strings and
// `(Join-Path a b)` are read as their values (round 1).
import type { Node, Parser, Tree } from 'web-tree-sitter';
import { loseCwd, unknownCwd, type CwdState } from './cwd';
import { emitCall, type RawCall, type Scope } from './normalise';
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
  if (node.type === 'parenthesized_expression') return joinPathValue(node.text) ?? node.text;
  const text = asciiQuotes(node.text);
  // Here-strings: `@'` or `@"`, a new line, the text, a new line, `'@` or `"@`.
  const here = /^@(['"])\r?\n([\s\S]*?)\r?\n?\1@$/.exec(text);
  if (here !== null) {
    const body = here[2] ?? '';
    return here[1] === "'" ? body : body.replace(/`(.)/gs, '$1');
  }
  if (/^'.*'$/s.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  const unescaped = text.replace(/`(.)/gs, '$1');
  if (/^".*"$/s.test(text)) return unescaped.slice(1, -1).replace(/""/g, '"');
  return unescaped;
}

interface Args {
  args: string[];
  wild: Wild[];
  globs: boolean[];
  redirects: NormalCall['redirects'];
}

function argsOf(elements: Node | undefined): Args {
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
        target: target === undefined ? '' : valueOf(target).trim(),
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
    const value = valueOf(n);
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
    out.args.push(parameter ? n.text.replace(DASHES, '-') : value);
    out.wild.push(wild);
    out.globs.push(n.type === 'generic_token' && /[*?[]/.test(n.text));
  }
  return out;
}

/** PowerShell's own functions `cd..` and `cd\`. */
const CD_FUNCTIONS: Readonly<Record<string, string>> = { 'cd..': '..', 'cd\\': '\\' };

function rawCall(cmd: Node, depth: number, fromPipe: NormalCall['fromPipe']): RawCall {
  const children = named(cmd);
  const nameNode = children.find(
    (n) => n.type === 'command_name' || n.type === 'command_name_expr',
  );
  const { args, wild, globs, redirects } = argsOf(
    children.find((n) => n.type === 'command_elements'),
  );
  let name = nameNode === undefined ? '' : valueOf(nameNode).trim();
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
function expressionWrite(node: Node, depth: number): RawCall {
  const { redirects } = argsOf(node);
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
  };
  switch (n.type) {
    case 'program':
      return named(n).map((c) => ({ ...base, node: c, conditional: null, top: true }));
    case 'statement_list':
      return named(n).map((c) => ({
        ...base,
        node: c,
        conditional: f.top ? f.conditional : (f.conditional ?? 'a cd inside a block'),
      }));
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

const BUILT_SCRIPT = /\[scriptblock\]::create\s*\(|\.InvokeScript\s*\(|\.NewScriptBlock\s*\(/i;

/**
 * PowerShell 7 forms the grammar does not know, rewritten to ones it does with the same
 * commands in them: `1MB` (a number), `??` and `??=`, the ternary `? :` and switch clauses on
 * one line. Used only when the text does not parse and the rewrite does.
 */
function tolerantText(text: string): string {
  return text
    .replace(/(?<=[\s(=,<>+*/-])(\d+(?:\.\d+)?)(?:kb|mb|gb|tb|pb)\b(?![\\/.:-])/gi, '$1')
    .replace(/\?\?=/g, '=')
    .replace(/\s\?\?\s/g, ' -or ')
    .replace(/\s\?\s(?=[\s\S]*\s:\s)/g, ' -and ')
    .replace(/(?<=-and [^:]*?)\s:\s/g, ' -and ')
    .replace(
      /\}[ \t]+(?=(?!(?:else|elseif|catch|finally|until|while)\b)(?:default|'[^'\n]*'|"[^"\n]*"|[\w.]+)\s*\{)/gi,
      '}\n',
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

/** `[IO.File]::WriteAllText(...)`, `[System.IO.Directory]::Move(...)`: .NET file calls. */
const DOTNET_FILE = /\[(?:system\.)?io\.(file|directory)\]::(\w+)\s*\(/gi;
/** One argument of a .NET call: a string, or anything else up to `,` or `)` at depth 0. */
const DOTNET_ARG =
  /\s*('(?:[^']|'')*'|"(?:[^"`]|`.)*"|[^,()'"]*(?:\([^()]*\)[^,()'"]*)*)\s*(,|\))/y;

/** The .NET file calls of a text as raw calls named `[io.file]::<method>` (lower case). */
function dotnetFileCalls(text: string, depth: number): RawCall[] {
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
          args.push(word);
          wild.push('pos');
        }
      }
      at = DOTNET_ARG.lastIndex;
      if (arg[2] === ')') break;
    }
    out.push({
      shell: 'pwsh',
      name: `[io.${(m[1] ?? '').toLowerCase()}]::${(m[2] ?? '').toLowerCase()}`,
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
  };
  const stack: Frame[] = [root];
  /** The cwd of a command in a job's script block: unknown, and its moves stay inside. */
  const scopeOf = (f: Frame): Scope => {
    const cwd: CwdState =
      f.elsewhere === null ? item.cwd : { cwd: unknownCwd(f.elsewhere), stack: [], moves: 0 };
    return { cwd, conditional: f.conditional, wrappers: item.wrappers };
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
      const raw = rawCall(cmd, depth, fromPipeOf(f.prev, emitted));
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
      emitCall(ctx, expressionWrite(cmd, depth), scopeOf(f));
    }
    const children = childFrames(f);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as Frame);
  }
  if (movedUntil !== null) loseCwd(item.cwd, 'a cd right of &&');
  // .NET file calls are expressions, not commands; they run in the process's own folder,
  // which PowerShell does not move with Set-Location.
  for (const raw of dotnetFileCalls(text, item.depth + 1)) {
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
