// Bash reader: walks the unbash tree (ported from the spike's walker) and hands every simple
// command to the normaliser. Command and process substitutions are read as calls one level
// deeper; their cwd moves do not leak out. Moves under `||`, `if`, `case`, a loop, a function
// or a pipeline make the cwd unknown for everything after them.
import { forEachChild, parse } from 'unbash';
import type {
  AndOr,
  Assignment,
  Command,
  CompoundList,
  Pipeline,
  PipelineNode,
  Redirection,
  Script,
  Statement,
  SyntaxNode,
  Word,
} from 'unbash';
import { forkCwd, loseCwd, unknownCwd } from './cwd';
import { emitCall, programOf, type RawCall, type Scope } from './normalise';
import type { PendingText, ReadContext } from './read';
import type { NormalCall, Wild } from './types';

type AnyNode = { readonly type?: string } & Record<string, unknown>;

const DYNAMIC_PARTS = new Set([
  'SimpleExpansion',
  'ParameterExpansion',
  'CommandExpansion',
  'ArithmeticExpansion',
  'ProcessSubstitution',
]);

/** unbash computes `parts` lazily (not an own enumerable key), so it is read by name. */
function partsOf(node: unknown): AnyNode[] {
  if (node === null || typeof node !== 'object') return [];
  const parts = (node as { parts?: unknown }).parts;
  return Array.isArray(parts) ? (parts as AnyNode[]) : [];
}

/** The child nodes of `node`, lazy ones included (assignment values, arithmetic, heredocs). */
function childrenOf(node: unknown): SyntaxNode[] {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node as SyntaxNode[];
  const out: SyntaxNode[] = [];
  forEachChild(node as SyntaxNode, (child) => out.push(child));
  return out;
}

function isDynamic(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (DYNAMIC_PARTS.has((node as AnyNode).type ?? '')) return true;
  return childrenOf(node).some(isDynamic);
}

/** Unquoted brace expansion or a glob at the top level of a word (quotes stop both). */
function hasExpansion(word: Word | undefined, types: readonly string[]): boolean {
  return partsOf(word).some((p) => types.includes(p.type ?? ''));
}

const GLOBS = ['Glob', 'ExtendedGlob'];
const NAME_EXPANSIONS = ['BraceExpansion', ...GLOBS];

function wordValue(word: Word): string {
  // `value` is the word with quotes removed (computed lazily by unbash).
  return word.value;
}

/** `"${a[@]}"`, `"${a[*]}"`, `"$@"`: a quoted list expansion still gives one word per item. */
const LIST_EXPANSION = /\$\{[^}]*\[[@*]\][^}]*\}|\$@|\$\{@[^}]*\}/;

/**
 * An unquoted expansion, a list expansion or a word starting with a dash can become options;
 * "$x" cannot.
 */
function wildOf(word: Word): Wild {
  if (hasExpansion(word, ['BraceExpansion'])) return 'any';
  if (!isDynamic(word)) return null;
  const unquoted = partsOf(word).some((p) => DYNAMIC_PARTS.has(p.type ?? ''));
  const list = LIST_EXPANSION.test(word.text);
  return unquoted || list || wordValue(word).startsWith('-') ? 'any' : 'pos';
}

const LOCATION = new Set(['cd', 'pushd', 'popd']);
const IN_SHELL = new Set(['command', 'builtin']);

/** The command moves the cwd: `cd`, `pushd`, `popd`, also behind `command` or `builtin`. */
function movesCwd(cmd: Command): boolean {
  const words = [cmd.name, ...cmd.suffix].filter((w): w is Word => w?.type === 'Word');
  for (const word of words) {
    const name = programOf(wordValue(word), 'bash');
    if (LOCATION.has(name)) return true;
    if (!IN_SHELL.has(name) && !name.startsWith('-')) return false;
  }
  return false;
}

/** The subtree holds a move of the cwd (substitutions included; subshells do not leak). */
function containsLocation(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const n = node as AnyNode;
  if (n.type === 'Subshell') return false;
  if (n.type === 'Command' && movesCwd(n as unknown as Command)) return true;
  return childrenOf(node).some(containsLocation);
}

class BashWalker {
  private readonly maxDepth: number;

  constructor(
    private readonly ctx: ReadContext,
    private readonly wrappers: string[],
  ) {
    this.maxDepth = ctx.deps.settings.maxDepth;
  }

  script(script: Script, source: string, scope: Scope, depth: number): void {
    const own = script.source ?? source;
    this.list(script.commands, own, scope, depth);
  }

  private list(statements: readonly Statement[], source: string, scope: Scope, depth: number) {
    for (const st of statements) {
      if (st.background === true) {
        const bg = { ...scope, cwd: forkCwd(scope.cwd), sequential: false };
        this.node(st.command, source, bg, depth);
      } else {
        this.node(st.command, source, scope, depth);
      }
    }
  }

  private body(list: CompoundList | undefined, source: string, scope: Scope, depth: number) {
    if (list !== undefined) this.list(list.commands, source, scope, depth);
  }

  /** Walks one node; returns the call a following pipe stage reads from. */
  private node(
    node: PipelineNode | AndOr,
    source: string,
    scope: Scope,
    depth: number,
    fromPipe: NormalCall['fromPipe'] = null,
  ): NormalCall['fromPipe'] {
    const unknownOutput = { literalText: null };
    const cond = (reason: string): Scope => ({
      ...scope,
      conditional: scope.conditional ?? reason,
    });
    switch (node.type) {
      case 'AndOr':
        return this.andOr(node, source, scope, depth);
      case 'Pipeline':
        this.pipeline(node, source, scope, depth);
        return unknownOutput;
      case 'Command':
        return this.command(node, source, scope, depth, fromPipe) ?? unknownOutput;
      case 'If': {
        const inner = cond('a cd inside if');
        this.body(node.clause, source, inner, depth);
        this.body(node.then, source, inner, depth);
        for (const elif of node.elif) {
          this.body(elif.clause, source, inner, depth);
          this.body(elif.then, source, inner, depth);
        }
        this.body(node.else, source, inner, depth);
        return unknownOutput;
      }
      case 'For':
      case 'Select':
      case 'ArithmeticFor':
      case 'While': {
        // A move in a loop body changes the cwd of the next round's earlier calls too.
        if (containsLocation(node)) scope.cwd.cwd = unknownCwd('a cd inside a loop');
        // A loop runs its body again after its later calls: no plain sequence inside.
        const inner = { ...cond('a cd inside a loop'), sequential: false };
        if (node.type === 'While') this.body(node.clause, source, inner, depth);
        if (node.type === 'For' || node.type === 'Select') {
          this.substitutions(node.wordlist, source, scope, depth + 1);
        }
        if (node.type === 'ArithmeticFor') {
          const header = [node.initialize, node.test, node.update];
          this.substitutions(header, source, scope, depth + 1);
        }
        this.body(node.body, source, inner, depth);
        return unknownOutput;
      }
      case 'Case': {
        this.substitutions(node.word, source, scope, depth + 1);
        // Bash expands the patterns too: a substitution there runs.
        for (const item of node.items) this.substitutions(item.pattern, source, scope, depth + 1);
        const inner = cond('a cd inside case');
        for (const item of node.items) this.body(item.body, source, inner, depth);
        return unknownOutput;
      }
      case 'Subshell':
        this.body(node.body, source, { ...scope, cwd: forkCwd(scope.cwd) }, depth);
        return unknownOutput;
      case 'BraceGroup':
        this.body(node.body, source, scope, depth);
        return unknownOutput;
      case 'Function': {
        // The body runs whenever it is called, from wherever the cwd is then.
        const inner: Scope = {
          ...scope,
          cwd: { cwd: unknownCwd('inside a function'), stack: [], moves: 0 },
          conditional: 'a cd inside a function',
          sequential: false,
        };
        const body = node.body;
        if (body.type === 'CompoundList') this.body(body, source, inner, depth);
        else this.node(body, source, inner, depth);
        if (containsLocation(body)) scope.cwd.cwd = unknownCwd('a cd inside a function');
        return unknownOutput;
      }
      case 'Redirected':
        this.node(node.command, source, scope, depth);
        // `{ ...; } > file`, `while ...; done < file`: the compound's own redirects.
        this.redirectOnly(node.redirects, source.slice(node.pos, node.end), scope, depth);
        this.substitutions(node.redirects, source, scope, depth + 1);
        return unknownOutput;
      case 'Coproc': {
        const inner = {
          ...cond('a cd inside a coprocess'),
          cwd: forkCwd(scope.cwd),
          sequential: false,
        };
        const body = node.body;
        if (body.type === 'CompoundList') this.body(body, source, inner, depth);
        else this.node(body, source, inner, depth);
        return unknownOutput;
      }
      default:
        // [[ ... ]] and (( ... )): only their substitutions run commands.
        this.substitutions(node, source, scope, depth + 1);
        return unknownOutput;
    }
  }

  private andOr(node: AndOr, source: string, scope: Scope, depth: number) {
    let afterOr = false;
    let movedAfterAnd = false;
    let last: NormalCall['fromPipe'] = null;
    for (const [i, command] of node.commands.entries()) {
      if (i > 0 && node.operators[i - 1] === '||') afterOr = true;
      const inner: Scope = afterOr
        ? { ...scope, conditional: scope.conditional ?? 'a cd right of ||' }
        : scope;
      const moves = scope.cwd.moves;
      last = this.node(command, source, inner, depth);
      if (i > 0 && scope.cwd.moves !== moves) movedAfterAnd = true;
    }
    // A move right of `&&` holds for the rest of this list; after it, the move may not have run.
    if (movedAfterAnd) loseCwd(scope.cwd, 'a cd right of &&');
    return last;
  }

  private pipeline(node: Pipeline, source: string, scope: Scope, depth: number): void {
    // The stages share one place in the sequence (round 3, lead decision 3).
    const group =
      scope.sequential === true && scope.seqGroup === undefined && this.ctx.atRoot
        ? this.ctx.nextSeq()
        : scope.seqGroup;
    const inner: Scope =
      node.commands.length > 1
        ? {
            ...scope,
            conditional: scope.conditional ?? 'a cd inside a pipeline',
            ...(group === undefined ? { sequential: false } : { seqGroup: group }),
          }
        : scope;
    let prev: NormalCall['fromPipe'] = null;
    for (const command of node.commands) {
      prev = this.node(command, source, inner, depth, prev);
    }
  }

  private command(
    cmd: Command,
    source: string,
    scope: Scope,
    depth: number,
    fromPipe: NormalCall['fromPipe'],
  ): NormalCall | null {
    const all = [...cmd.prefix, ...cmd.suffix];
    if (cmd.name === undefined) {
      // Assignments and redirects only: their substitutions still run, and a bare redirect
      // (`> file`, `$(< file)`) opens its file like `: > file`.
      this.redirectOnly(all, source.slice(cmd.pos, cmd.end), scope, depth);
      this.substitutions(all, source, scope, depth + 1);
      return null;
    }
    const argWords = cmd.suffix.filter(
      (w): w is Word | Assignment => w.type === 'Word' || w.type === 'Assignment',
    );
    let stdinText: string | null = null;
    let stdinDynamic = false;
    const redirects: NormalCall['redirects'] = [];
    for (const r of all) {
      if (r.type === 'HereDoc') {
        stdinText = r.body.text;
        stdinDynamic = r.delimiter?.quoted !== true && isDynamic(r.body);
      } else if (r.type === 'HereString') {
        stdinText = r.target === undefined ? '' : wordValue(r.target);
        stdinDynamic = isDynamic(r.target);
      } else if (r.type === 'Redirect') {
        redirects.push(redirectOf(r));
      }
    }
    const raw: RawCall = {
      shell: 'bash',
      name: wordValue(cmd.name),
      computedName: isDynamic(cmd.name) || hasExpansion(cmd.name, NAME_EXPANSIONS),
      args: argWords.map((w) => (w.type === 'Word' ? wordValue(w) : assignmentValue(w))),
      wild: argWords.map((w) => (w.type === 'Word' ? wildOf(w) : isDynamic(w) ? 'pos' : null)),
      globs: argWords.map((w) => w.type === 'Word' && hasExpansion(w, GLOBS)),
      text: source.slice(cmd.pos, cmd.end),
      fromPipe,
      stdinText,
      stdinDynamic,
      redirects,
      depth,
    };
    const call = emitCall(this.ctx, raw, { ...scope, wrappers: this.wrappers });
    this.substitutions([cmd.name, ...all], source, scope, depth + 1);
    return call;
  }

  /** A call `:` that carries redirects with no command of their own; none when there are none. */
  private redirectOnly(nodes: readonly unknown[], text: string, scope: Scope, depth: number) {
    const redirects = nodes
      .filter((r): r is Extract<Redirection, { type: 'Redirect' }> => {
        return (r as AnyNode | null)?.type === 'Redirect';
      })
      .map(redirectOf);
    if (redirects.length === 0) return;
    const raw: RawCall = {
      shell: 'bash',
      name: ':',
      computedName: false,
      args: [],
      wild: [],
      globs: [],
      text,
      fromPipe: null,
      stdinText: null,
      stdinDynamic: false,
      redirects,
      depth,
    };
    emitCall(this.ctx, raw, { ...scope, wrappers: this.wrappers });
  }

  /** Reads the command and process substitutions anywhere below `node`. */
  private substitutions(node: unknown, source: string, scope: Scope, depth: number): void {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) this.substitutions(n, source, scope, depth);
      return;
    }
    const n = node as AnyNode;
    if (n.type === 'Script') {
      if (depth > this.maxDepth) {
        const script = n as unknown as Script;
        this.ctx.report(
          'too-deep',
          `nested deeper than ${String(this.maxDepth)} levels`,
          (script.source ?? source).slice(script.pos, script.end),
        );
        return;
      }
      // A substitution runs before the command it is part of: no plain sequence inside.
      const inner = { ...scope, cwd: forkCwd(scope.cwd), sequential: false };
      this.script(n as unknown as Script, source, inner, depth);
      return;
    }
    for (const child of childrenOf(n)) this.substitutions(child, source, scope, depth);
  }
}

/** `name='a b'` as `name=a b` (quotes removed, like any word); an array keeps its text. */
function assignmentValue(w: Assignment): string {
  if (w.value.type !== 'Word' || w.index !== undefined) return w.text;
  return `${w.name}${w.append === true ? '+' : ''}=${wordValue(w.value)}`;
}

function redirectOf(r: Extract<Redirection, { type: 'Redirect' }>): NormalCall['redirects'][0] {
  const fd = r.descriptor?.type === 'FileDescriptor' ? String(r.descriptor.value) : '';
  return {
    op: fd + r.operator,
    target: r.target === undefined ? '' : wordValue(r.target),
    wild: isDynamic(r.target),
  };
}

export function readBash(ctx: ReadContext, item: PendingText): void {
  const ast = parse(item.text);
  const first = ast.errors?.[0];
  if (first !== undefined) {
    ctx.report('parse-error', `does not parse as Bash: ${first.message}`, item.text);
  }
  const walker = new BashWalker(ctx, item.wrappers);
  walker.script(
    ast,
    item.text,
    { cwd: item.cwd, conditional: null, wrappers: item.wrappers, sequential: true },
    item.depth,
  );
}
