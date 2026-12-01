// PowerShell reader: walks the tree-sitter-powershell tree (ported from the spike) and hands
// every command to the normaliser. Location moves count only at statement level; a move inside
// a branch, loop, script block, function, pipeline, sub-expression or right of `||` makes the
// cwd unknown for everything after it.
import type { Node, Parser } from 'web-tree-sitter';
import { loseCwd } from './cwd';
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
  if (PS_DYNAMIC.has(node.type)) return true;
  if (node.type === 'verbatim_string_characters') return false;
  return node.namedChildren.some(isDynamic);
}

function named(node: Node): Node[] {
  return node.namedChildren;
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
  const text = node.text;
  if (/^'.*'$/s.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  const unescaped = text.replace(/`(.)/gs, '$1');
  if (/^".*"$/s.test(text)) return unescaped.slice(1, -1).replace(/""/g, '"');
  return unescaped;
}

/** Why a move by this command may not apply in order; null at statement level. */
function conditionalOf(cmd: Node): string | null {
  const chain = cmd.parent;
  if (chain?.type !== 'pipeline_chain') return 'a cd inside an expression';
  if (named(chain).filter((n) => n.type === 'command').length > 1) return 'a cd inside a pipeline';
  const pipeline = chain.parent;
  if (pipeline?.type !== 'pipeline') return 'a cd inside an expression';
  for (const child of pipeline.children) {
    if (child.id === chain.id) break;
    if (child.type === 'pipeline_chain_tail' && child.text.includes('||')) {
      return 'a cd right of ||';
    }
  }
  const list = pipeline.parent;
  if (list?.type !== 'statement_list' || list.parent?.type !== 'program') {
    return 'a cd inside a block';
  }
  return null;
}

/** The end of the pipeline when this command stands right of `&&`; null otherwise. */
function andChainEnd(cmd: Node): number | null {
  const chain = cmd.parent;
  const pipeline = chain?.parent;
  if (chain?.type !== 'pipeline_chain' || pipeline?.type !== 'pipeline') return null;
  for (const child of pipeline.children) {
    if (child.id === chain.id) return null;
    if (child.type === 'pipeline_chain_tail' && child.text.includes('&&')) return pipeline.endIndex;
  }
  return null;
}

/** Commands this command sits inside (in its arguments, a script block, a sub-expression). */
function nesting(cmd: Node): number {
  let count = 0;
  for (let n = cmd.parent; n !== null; n = n.parent) if (n.type === 'command') count++;
  return count;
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
      out.args[last] = `${out.args[last] ?? ''}:${n.text}`;
      // A computed switch value can turn the switch on or off.
      if (wild !== null && !/^\$(true|false)$/i.test(n.text)) out.wild[last] = 'any';
      glue = false;
      continue;
    }
    out.args.push(n.type === 'command_parameter' ? n.text : value);
    out.wild.push(wild);
    out.globs.push(n.type === 'generic_token' && /[*?[]/.test(n.text));
  }
  return out;
}

function rawCall(cmd: Node, depth: number, fromPipe: NormalCall['fromPipe']): RawCall {
  const children = named(cmd);
  const nameNode = children.find(
    (n) => n.type === 'command_name' || n.type === 'command_name_expr',
  );
  const { args, wild, globs, redirects } = argsOf(
    children.find((n) => n.type === 'command_elements'),
  );
  return {
    shell: 'pwsh',
    name: nameNode === undefined ? '' : valueOf(nameNode).trim(),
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

/** What the previous stage of a pipe gives this command. */
function previousInPipe(
  cmd: Node,
  emitted: Map<number, NormalCall | null>,
): NormalCall['fromPipe'] {
  if (cmd.parent?.type !== 'pipeline_chain') return null;
  let prev = cmd.previousNamedSibling;
  while (prev !== null && prev.type === 'comment') prev = prev.previousNamedSibling;
  if (prev === null) return null;
  if (prev.type === 'command') return emitted.get(prev.id) ?? { literalText: null };
  // An expression at the start of a pipe, such as a string piped into iex.
  return { literalText: isDynamic(prev) ? null : valueOf(prev) };
}

export function readPowerShell(ctx: ReadContext, item: PendingText, parser: TreeParser): void {
  const tree = parser.parse(item.text);
  if (tree === null) {
    ctx.report('parse-error', 'does not parse as PowerShell', item.text);
    return;
  }
  if (tree.rootNode.hasError) ctx.report('parse-error', 'does not parse as PowerShell', item.text);
  const { maxDepth } = ctx.deps.settings;
  const emitted = new Map<number, NormalCall | null>();
  // End of the `&&` chain a location move ran in; after it the move may not have run.
  let movedUntil: number | null = null;
  for (const cmd of tree.rootNode.descendantsOfType('command')) {
    if (movedUntil !== null && cmd.startIndex >= movedUntil) {
      loseCwd(item.cwd, 'a cd right of &&');
      movedUntil = null;
    }
    const depth = item.depth + nesting(cmd);
    if (depth > maxDepth) {
      ctx.report('too-deep', `nested deeper than ${String(maxDepth)} levels`, cmd.text);
      continue;
    }
    const raw = rawCall(cmd, depth, previousInPipe(cmd, emitted));
    const scope: Scope = {
      cwd: item.cwd,
      conditional: conditionalOf(cmd),
      wrappers: item.wrappers,
    };
    const moves = item.cwd.moves;
    emitted.set(cmd.id, emitCall(ctx, raw, scope));
    const chainEnd = andChainEnd(cmd);
    if (item.cwd.moves !== moves && chainEnd !== null) movedUntil = chainEnd;
  }
  if (movedUntil !== null) loseCwd(item.cwd, 'a cd right of &&');
  if (/\[scriptblock\]::create\s*\(/i.test(item.text)) {
    ctx.report('computed-text', 'builds a script block at run time', item.text);
  }
  tree.delete();
}
