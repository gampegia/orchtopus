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
  For,
  Pipeline,
  PipelineNode,
  Redirection,
  Script,
  Statement,
  SyntaxNode,
  Word,
} from 'unbash';
import { hasGlobPart, resolveWord, type BashVars } from './bash-words';
import { forkCwd, loseCwd, unknownCwd } from './cwd';
import { emitCall, PLAIN_PAGER_VALUE, programOf, type RawCall, type Scope } from './normalise';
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

/**
 * Bash variable tracking fails closed (round 4 review 2): a tracked value stays known only
 * while every call after its assignment is one that cannot set shell variables. These names are
 * shell builtins and keywords; any other name runs a program file, which cannot.
 */
const SHELL_BUILTINS = new Set([
  ...['.', ':', '[', 'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command'],
  ...['compgen', 'complete', 'compopt', 'continue', 'declare', 'dirs', 'disown', 'echo'],
  ...['enable', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts', 'hash'],
  ...['help', 'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile', 'popd', 'printf'],
  ...['pushd', 'pwd', 'read', 'readarray', 'readonly', 'return', 'set', 'shift', 'shopt'],
  ...['source', 'suspend', 'test', 'times', 'trap', 'true', 'type', 'typeset', 'ulimit', 'umask'],
  ...['unalias', 'unset', 'wait', 'coproc', 'function', 'time', '!', '[[', ']]', '{', '}'],
]);
/** Builtins that cannot set a shell variable (`printf` without `-v`, `test` without `-v`). */
const PLAIN_BUILTINS = new Set(['cd', 'echo', 'printf', 'test', '[', 'true', 'false', ':']);
/** Calls that may define functions or run text: no value is tracked after them any more. */
const STOPS_TRACKING = new Set([
  ...['eval', 'source', '.', 'trap', 'builtin', 'command', 'enable', 'mapfile', 'readarray'],
  ...['readonly', 'fc', 'time', 'alias'],
]);
/** `export x=1`: assigns the names it is given, like `x=1`; any other word stops tracking. */
const DECLARE = new Set(['export', 'declare', 'typeset', 'local']);
const VARIABLE_NAME = /^[A-Za-z_]\w*$/;
/** Names bash sets itself, or that no assignment can set to a lasting literal. */
const SHELL_SET_NAMES = new Set([
  ...['_', 'PWD', 'OLDPWD', 'REPLY', 'OPTARG', 'OPTIND', 'RANDOM', 'SRANDOM', 'SECONDS'],
  ...['LINENO', 'EPOCHSECONDS', 'EPOCHREALTIME', 'PIPESTATUS', 'DIRSTACK', 'COPROC', 'MAPFILE'],
  ...['FUNCNAME', 'GROUPS', 'HISTCMD', 'PPID', 'UID', 'EUID', 'SHLVL', 'COLUMNS', 'LINES'],
]);
/**
 * Text that may set variables where no call shows it, or changes how values expand: aliases,
 * readonly names, arithmetic, assigning, indirect or transforming expansions, `{x}>` redirects,
 * IFS, PS4 and the BASH_ arrays. No value is tracked in a text that holds any of them.
 */
const UNTRACKABLE_TEXT =
  /\b(?:alias|readonly|command_not_found_handle|PS4|IFS|BASH_\w*)\b|\(\(|\$\[|\$\{[\s|!]|\$\{[^}]*[=[@]|\{[A-Za-z_]\w*\}\s*[<>]/;
/** A function definition anywhere in the text, also inside quotes (`eval 'f() { ...; }'`). */
const FUNCTION_DEFINITION =
  /(?:^|[\s;&|(){}`'"])function\s+([^\s;&|(){}<>'"`]+)|(?<![^\s;&|(){}<>'"`])([^\s;&|(){}<>'"`=$]+)\s*\(\s*\)/g;
/** `[[ $n -eq 1 ]]` evaluates its operands as arithmetic; `-v a[i]` evaluates the index. */
const ARITHMETIC_TEST = /\s-(?:eq|ne|lt|le|gt|ge|v|R)\s/;

/** The names the text defines as functions, wherever it does. */
function functionNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(FUNCTION_DEFINITION)) out.add(m[1] ?? m[2] ?? '');
  return out;
}

/** What a call may do to shell variables. */
type Effect = 'none' | 'declare' | 'forget' | 'stop';

/** The variables a part of the text may set when it runs; `all`: any of them. */
interface Assigns {
  names: Set<string>;
  all: boolean;
}

const EMPTY_VARS: BashVars = new Map();
/** A for loop body is read once per literal word, up to this many words in all (round 4). */
const MAX_LOOP_RUNS = 16;
/**
 * Variables whose value git (or a program that runs git) runs as a command (round 4):
 * `GIT_SSH_COMMAND='...' git fetch`. EDITOR, VISUAL and PAGER count when the program is git.
 */
const GIT_COMMAND_ENV = new Set([
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_PAGER',
  'GIT_ASKPASS',
  'GIT_EXTERNAL_DIFF',
  'GIT_PROXY_COMMAND',
]);
const GIT_ONLY_ENV = new Set(['EDITOR', 'VISUAL', 'PAGER']);

class BashWalker {
  private readonly maxDepth: number;
  /** Variables assigned earlier in this text (round 4); null: not a known literal. */
  private readonly vars = new Map<string, string | null>();
  private loopRuns = 0;
  /** False once a call may have defined functions or set any variable at any time. */
  private tracking: boolean;
  /** The names the text defines as functions: a call of one may set any variable. */
  private readonly functionNames: Set<string>;

  /** The variables with a known value, none once tracking stopped. */
  private get known(): BashVars {
    return this.tracking ? this.vars : EMPTY_VARS;
  }

  /** Forgets what `assigns` may set (a loop's next round). */
  private forget(assigns: Assigns): void {
    if (assigns.all) this.vars.clear();
    else for (const name of assigns.names) this.vars.set(name, null);
  }

  /** The variables the nodes may set when they run: assignments, and anything after a call. */
  private assignsIn(nodes: readonly unknown[], source: string): Assigns {
    const out: Assigns = { names: new Set(), all: false };
    const visit = (node: unknown): void => {
      if (node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const n of node) visit(n);
        return;
      }
      const n = node as AnyNode;
      if (n.type === 'Assignment') {
        const a = n as unknown as Assignment;
        out.names.add(a.name);
        if (a.index !== undefined) out.all = true;
      }
      if (n.type === 'For' || n.type === 'Select') {
        out.names.add(wordValue((n as unknown as For).name));
      }
      if (n.type === 'ArithmeticCommand' || n.type === 'ArithmeticFor' || n.type === 'Coproc') {
        out.all = true;
      }
      if (n.type === 'TestCommand' && this.testSets(n, source)) out.all = true;
      if (n.type === 'Command') {
        const cmd = n as unknown as Command;
        const effect = this.effectOf(cmd, staticArgs(cmd));
        if (effect === 'forget' || effect === 'stop') out.all = true;
      }
      for (const child of childrenOf(n)) visit(child);
    };
    visit(nodes);
    return out;
  }

  /** `[[ ... ]]` with an arithmetic operand may assign through it. */
  private testSets(node: AnyNode, source: string): boolean {
    const { pos, end } = node as unknown as { pos: number; end: number };
    return ARITHMETIC_TEST.test(source.slice(pos, end));
  }

  /**
   * What a call may do to shell variables (round 4 review 2): only plain programs and a few
   * builtins leave them alone; a function, a computed program or any other builtin does not.
   * `args` are the call's words as read; null: computed.
   */
  private effectOf(cmd: Command, args: readonly (string | null)[]): Effect {
    if (cmd.name === undefined) return 'none';
    if (isDynamic(cmd.name) || hasExpansion(cmd.name, NAME_EXPANSIONS)) return 'stop';
    const name = wordValue(cmd.name);
    if (this.functionNames.has(name)) return 'forget';
    if (cmd.redirects.some((r) => r.descriptor?.type === 'FileDescriptorVariable')) {
      return 'forget';
    }
    if (name.includes('/')) return 'none';
    // `command -v git` only looks a name up.
    const lookup = args.length > 0 && args.every((a) => a !== null && /^-[vV]$|^[^-]/.test(a));
    if (name === 'command' && (args[0] === '-v' || args[0] === '-V') && lookup) return 'none';
    if (STOPS_TRACKING.has(name)) return 'stop';
    if (DECLARE.has(name)) {
      const plain = cmd.suffix.every(
        (w) =>
          w.type !== 'Word' &&
          (w.type !== 'Assignment' || (VARIABLE_NAME.test(w.name) && w.index === undefined)),
      );
      return plain ? 'declare' : 'stop';
    }
    if (name === 'printf' && args.some((a) => a === null || a.startsWith('-v'))) return 'forget';
    if ((name === 'test' || name === '[') && args.some((a) => a === null || a === '-v')) {
      return 'forget';
    }
    if (PLAIN_BUILTINS.has(name)) return 'none';
    return SHELL_BUILTINS.has(name) ? 'forget' : 'none';
  }

  /** Applies what a call may do to the tracked values. */
  private track(cmd: Command, args: readonly (string | null)[], scope: Scope): void {
    const effect = this.effectOf(cmd, args);
    if (effect === 'stop') {
      this.tracking = false;
      this.vars.clear();
      return;
    }
    if (effect === 'forget') {
      this.vars.clear();
      return;
    }
    // `x=1 cmd`: x may stay set after a special builtin (POSIX mode); it is not known.
    for (const a of cmd.prefix) if (a.type === 'Assignment') this.vars.set(a.name, null);
    if (effect === 'declare') {
      for (const w of cmd.suffix) if (w.type === 'Assignment') this.assign(w, scope);
    }
  }

  constructor(
    private readonly ctx: ReadContext,
    private readonly wrappers: string[],
    text: string,
  ) {
    this.maxDepth = ctx.deps.settings.maxDepth;
    this.tracking = !UNTRACKABLE_TEXT.test(text);
    this.functionNames = functionNames(text);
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
        // A later round sees what an earlier one set: what the loop sets is not known in it
        // (round 4 review).
        const parts = node.type === 'While' ? [node.clause, node.body] : [node.body];
        this.forget(this.assignsIn(parts, source));
        if (node.type === 'Select') this.vars.set(wordValue(node.name), null);
        if (node.type === 'While') this.body(node.clause, source, inner, depth);
        if (node.type === 'For' || node.type === 'Select') {
          this.substitutions(node.wordlist, source, scope, depth + 1);
        }
        if (node.type === 'ArithmeticFor') {
          const header = [node.initialize, node.test, node.update];
          this.substitutions(header, source, scope, depth + 1);
        }
        if (node.type === 'For') {
          this.forLoop(node, source, inner, depth);
          return unknownOutput;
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
      case 'Subshell': {
        // Variables set in a subshell stay there (round 4 review).
        const saved = new Map(this.vars);
        this.body(node.body, source, { ...scope, cwd: forkCwd(scope.cwd) }, depth);
        this.vars.clear();
        for (const [name, value] of saved) this.vars.set(name, value);
        return unknownOutput;
      }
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
        // A call of the function may set any variable (round 4 review 2).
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
        // A coprocess sets COPROC or its own name (round 4 review 2).
        this.vars.clear();
        return unknownOutput;
      }
      default:
        // [[ ... ]] and (( ... )): only their substitutions run commands; `((x=1))` sets x.
        if (node.type === 'ArithmeticCommand') this.vars.clear();
        if (node.type === 'TestCommand' && this.testSets(node as unknown as AnyNode, source)) {
          this.vars.clear();
        }
        this.substitutions(node, source, scope, depth + 1);
        return unknownOutput;
    }
  }

  /**
   * `for f in .env .env.local; do cat "$f"; done`: the body is read once per literal word, with
   * the loop variable set to it (round 4); with words not known, once with the variable unknown.
   */
  private forLoop(node: For, source: string, inner: Scope, depth: number): void {
    const name = wordValue(node.name);
    const words = node.wordlist?.map((w) => resolveWord(w, this.known)) ?? [null];
    const values = words.every((w) => w !== null) ? words.flat() : null;
    if (values !== null && values.length > 0 && this.loopRuns + values.length <= MAX_LOOP_RUNS) {
      this.loopRuns += values.length;
      for (const value of values) {
        this.vars.set(name, value);
        this.body(node.body, source, inner, depth);
      }
    } else {
      this.vars.set(name, null);
      this.body(node.body, source, inner, depth);
    }
    this.vars.set(name, null);
  }

  /** Records `name=value`: known only when it runs for sure, in order, with a literal value. */
  private assign(a: Assignment, scope: Scope): void {
    const sure = this.tracking && scope.conditional === null && scope.sequential === true;
    const trackable = VARIABLE_NAME.test(a.name) && !SHELL_SET_NAMES.has(a.name);
    if (!sure || !trackable || a.value.type !== 'Word' || a.index !== undefined) {
      this.vars.set(a.name, null);
      return;
    }
    const value = resolveWord(a.value, this.known, false);
    const before = this.vars.get(a.name);
    if (value === null || value.length !== 1) this.vars.set(a.name, null);
    else if (a.append === true) {
      this.vars.set(a.name, typeof before === 'string' ? before + (value[0] ?? '') : null);
    } else this.vars.set(a.name, value[0] ?? '');
  }

  /** The words of an argument: known variables put in, braces expanded; null: computed. */
  private resolved(word: Word): string[] | null {
    if (!isDynamic(word) && !hasExpansion(word, ['BraceExpansion'])) return null;
    const words = resolveWord(word, this.known);
    // Options built by brace expansion (`rm -{r,f}`) stay computed: unreadable, as before.
    const braceOption =
      hasExpansion(word, ['BraceExpansion']) && words?.some((w) => w.startsWith('-')) === true;
    return braceOption ? null : words;
  }

  /** `GIT_SSH_COMMAND='rm -rf x' git fetch`: git runs the variable's text (round 4). */
  private commandEnv(cmd: Command, call: NormalCall, scope: Scope, depth: number): void {
    for (const a of cmd.prefix) {
      if (a.type !== 'Assignment') continue;
      const git =
        GIT_COMMAND_ENV.has(a.name) || (GIT_ONLY_ENV.has(a.name) && call.program === 'git');
      if (!git) continue;
      const before = this.ctx.following;
      this.ctx.following = call;
      try {
        const value = a.value.type === 'Word' ? resolveWord(a.value, this.known, false) : null;
        if (value === null || value.length !== 1) {
          this.ctx.report(
            'computed-text',
            `${a.name} holds a command built at run time`,
            call.text,
          );
          continue;
        }
        const text = value[0] ?? '';
        // A plain pager (`GIT_PAGER=cat`) is no command (round 4, lead decision 2).
        if (PLAIN_PAGER_VALUE.test(text)) continue;
        const wrappers = [...this.wrappers, 'git'];
        this.ctx.nested(text, 'bash', depth + 1, forkCwd(scope.cwd), wrappers);
      } finally {
        this.ctx.following = before;
      }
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
    const last = node.commands.length - 1;
    for (const [i, command] of node.commands.entries()) {
      // Every stage but the last feeds the next one (security review).
      const stage = i < last ? { ...inner, captured: true } : inner;
      prev = this.node(command, source, stage, depth, prev);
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
      for (const a of cmd.prefix) {
        if (a.type !== 'Assignment') continue;
        this.assign(a, scope);
        // `a[x=1]=2`: the index is arithmetic and may assign (round 4 review 2).
        if (a.index !== undefined) this.vars.clear();
      }
      return null;
    }
    const argWords = cmd.suffix.filter(
      (w): w is Word | Assignment => w.type === 'Word' || w.type === 'Assignment',
    );
    const args: string[] = [];
    const wild: Wild[] = [];
    const globs: boolean[] = [];
    for (const w of argWords) {
      const words = w.type === 'Word' ? this.resolved(w) : null;
      if (w.type === 'Word' && words !== null) {
        const glob = hasGlobPart(w);
        for (const v of words) {
          args.push(v);
          wild.push(null);
          globs.push(glob);
        }
        continue;
      }
      args.push(w.type === 'Word' ? wordValue(w) : assignmentValue(w));
      wild.push(w.type === 'Word' ? wildOf(w) : isDynamic(w) ? 'pos' : null);
      globs.push(w.type === 'Word' && hasExpansion(w, GLOBS));
    }
    const nameWords = isDynamic(cmd.name) ? resolveWord(cmd.name, this.known, false) : null;
    const known = nameWords !== null && nameWords.length === 1;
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
        redirects.push(redirectOf(r, this.known));
      }
    }
    const raw: RawCall = {
      shell: 'bash',
      name: known ? (nameWords[0] ?? '') : wordValue(cmd.name),
      computedName: (isDynamic(cmd.name) && !known) || hasExpansion(cmd.name, NAME_EXPANSIONS),
      args,
      wild,
      globs,
      text: source.slice(cmd.pos, cmd.end),
      fromPipe,
      stdinText,
      stdinDynamic,
      redirects,
      depth,
    };
    const call = emitCall(this.ctx, raw, { ...scope, wrappers: this.wrappers });
    this.substitutions([cmd.name, ...all], source, scope, depth + 1);
    if (call !== null) this.commandEnv(cmd, call, scope, depth);
    this.track(
      cmd,
      args.map((a, i) => (wild[i] === null ? a : null)),
      scope,
    );
    return call;
  }

  /** A call `:` that carries redirects with no command of their own; none when there are none. */
  private redirectOnly(nodes: readonly unknown[], text: string, scope: Scope, depth: number) {
    const redirects = nodes
      .filter((r): r is Extract<Redirection, { type: 'Redirect' }> => {
        return (r as AnyNode | null)?.type === 'Redirect';
      })
      .map((r) => redirectOf(r, this.known));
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
      // A substitution runs before the command it is part of: no plain sequence inside. Its
      // output is used (security review).
      const inner = { ...scope, cwd: forkCwd(scope.cwd), sequential: false, captured: true };
      this.script(n as unknown as Script, source, inner, depth);
      return;
    }
    for (const child of childrenOf(n)) this.substitutions(child, source, scope, depth);
  }
}

/** A call's words as written; null: computed (a loop's body is checked before it runs). */
function staticArgs(cmd: Command): (string | null)[] {
  return cmd.suffix
    .filter((w): w is Word | Assignment => w.type === 'Word' || w.type === 'Assignment')
    .map((w) => {
      if (w.type === 'Assignment') return assignmentValue(w);
      return isDynamic(w) || hasExpansion(w, ['BraceExpansion']) ? null : wordValue(w);
    });
}

/** `name='a b'` as `name=a b` (quotes removed, like any word); an array keeps its text. */
function assignmentValue(w: Assignment): string {
  if (w.value.type !== 'Word' || w.index !== undefined) return w.text;
  return `${w.name}${w.append === true ? '+' : ''}=${wordValue(w.value)}`;
}

function redirectOf(
  r: Extract<Redirection, { type: 'Redirect' }>,
  vars: BashVars,
): NormalCall['redirects'][0] {
  const fd = r.descriptor?.type === 'FileDescriptor' ? String(r.descriptor.value) : '';
  // `> "$S"` after `S=~/.claude/settings.json` (round 4).
  const known =
    r.target !== undefined && isDynamic(r.target) ? resolveWord(r.target, vars, false) : null;
  if (known !== null && known.length === 1) {
    return { op: fd + r.operator, target: known[0] ?? '', wild: false };
  }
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
  const walker = new BashWalker(ctx, item.wrappers, item.text);
  walker.script(
    ast,
    item.text,
    { cwd: item.cwd, conditional: null, wrappers: item.wrappers, sequential: true },
    item.depth,
  );
}
