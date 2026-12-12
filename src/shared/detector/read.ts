// Entry point of the detector readers (spec 3.1): Bash text through unbash, PowerShell text
// through tree-sitter-powershell, cmd.exe text (reached only through nesting) through a small
// splitter. Every text is checked for limits and hidden characters before it is parsed; nested
// shell text is queued and read by the right reader. Rule matching is Task 8's engine.
import { readBash } from './bash-reader';
import { readCmd } from './cmd-reader';
import { forkCwd, newCwdState, type CwdState } from './cwd';
import { findHiddenChars } from './find-hidden';
import { readPowerShell, type TreeParser } from './powershell-reader';
import type { HiddenChar } from '../hidden-chars';
import type { NormalCall, ReaderDeps, ReaderSettings, ShellKind } from './types';

export type { PathFacts } from './paths';

export type UnreadableCode =
  | 'parse-error'
  | 'hidden-characters'
  | 'too-deep'
  | 'too-long'
  | 'computed-program'
  | 'computed-text'
  | 'unknown-option'
  | 'undecodable'
  | 'inline-git-alias'
  | 'git-config-env'
  | 'no-parser';

export interface UnreadableReason {
  code: UnreadableCode;
  /** Plain words for the log and the card. */
  detail: string;
  /** The call or text the reason is about. */
  text: string;
}

export interface ReadResult {
  calls: NormalCall[];
  unreadable: UnreadableReason[];
  /** Hidden characters of the top-level text (indexes into it). */
  hidden: HiddenChar[];
  /**
   * The nested texts read (`iex`, `pwsh -c`, `Start-Process` argument text): the text checks
   * run on them too (security review).
   */
  nested: { text: string; shell: ShellKind }[];
}

export const DEFAULT_READER_SETTINGS: ReaderSettings = { maxDepth: 6, maxTextLength: 10_000 };

/** One text a reader still has to read. */
export interface PendingText {
  text: string;
  shell: ShellKind;
  depth: number;
  cwd: CwdState;
  /** Wrappers whose command string this text is (`ssh host "..."`); prefixed to every call. */
  wrappers: string[];
  /** The call that queued this text (`cmd /c ...`, `bash -c ...`); null for the top text. */
  outer?: NormalCall | null;
}

/** What a reader needs from the read in progress. */
export interface ReadContext {
  readonly deps: ReaderDeps;
  readonly calls: NormalCall[];
  /** A text of this read sets GIT_DIR or GIT_WORK_TREE: git may run on another repository. */
  readonly gitEnv: boolean;
  /** A text of this read sets CDPATH: a Bash `cd` to a bare name may go elsewhere (round 3). */
  readonly cdPath: boolean;
  report(code: UnreadableCode, detail: string, text: string): void;
  /** Queues `text` for its reader; the cwd is copied, so moves inside do not leak out. */
  nested(text: string, shell: ShellKind, depth: number, cwd: CwdState, wrappers?: string[]): void;
  /**
   * Reads `text` now, before the rest of the text being read: `eval` and `source` run it in
   * this shell, so an alias it defines is known to later calls (round 3). Bash only; any other
   * shell's text is queued like `nested`.
   */
  inline(text: string, shell: ShellKind, depth: number, cwd: CwdState, wrappers?: string[]): void;
  /** The call whose nested texts are being queued now (set while a call is followed). */
  following: NormalCall | null;
  /** The calls the text being read now came from, outermost first. */
  readonly outers: readonly NormalCall[];
  /** The text being read now is the top-level text (not nested). */
  readonly atRoot: boolean;
  /** The next place in the sequential flow of the top-level text. */
  nextSeq(): number;
  /** Aliases defined earlier in this read (`alias g='...'`, `Set-Alias g git`); null: computed. */
  readonly aliases: { bash: Map<string, string | null>; pwsh: Map<string, string | null> };
  /** Script files written earlier in this read, with their text (null: not known). */
  readonly scripts: Map<string, string | null>;
}

/** Git config set through the environment can define aliases for the git call that follows. */
const GIT_CONFIG_ENV = /\bGIT_CONFIG(_(PARAMETERS|COUNT|KEY_\d+|GLOBAL|SYSTEM))?\b/i;
/** GIT_DIR or GIT_WORK_TREE set anywhere in the text (Bash, `env`, `$env:`, `set`). */
const GIT_REPO_ENV = /\bGIT_(DIR|WORK_TREE)\b/i;

class Reading implements ReadContext {
  readonly calls: NormalCall[] = [];
  readonly unreadable: UnreadableReason[] = [];
  readonly queue: PendingText[] = [];
  readonly nestedTexts: { text: string; shell: ShellKind }[] = [];
  gitEnv = false;
  cdPath = false;
  following: NormalCall | null = null;
  outers: readonly NormalCall[] = [];
  atRoot = true;
  readonly aliases = {
    bash: new Map<string, string | null>(),
    pwsh: new Map<string, string | null>(),
  };
  readonly scripts = new Map<string, string | null>();
  private seq = 0;
  private parser: Promise<TreeParser | null> | null = null;

  constructor(readonly deps: ReaderDeps) {}

  report(code: UnreadableCode, detail: string, text: string): void {
    if (this.unreadable.some((u) => u.code === code && u.text === text)) return;
    this.unreadable.push({ code, detail, text });
  }

  nested(text: string, shell: ShellKind, depth: number, cwd: CwdState, wrappers: string[] = []) {
    this.queue.push({ text, shell, depth, cwd: forkCwd(cwd), wrappers, outer: this.following });
  }

  inline(text: string, shell: ShellKind, depth: number, cwd: CwdState, wrappers: string[] = []) {
    if (shell !== 'bash') {
      this.nested(text, shell, depth, cwd, wrappers);
      return;
    }
    const item: PendingText = {
      text,
      shell,
      depth,
      cwd: forkCwd(cwd),
      wrappers,
      outer: this.following,
    };
    const saved = { outers: this.outers, atRoot: this.atRoot, following: this.following };
    try {
      if (this.prepare(item)) readBash(this, item);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.report('parse-error', `the reader failed: ${message}`, item.text);
    } finally {
      this.outers = saved.outers;
      this.atRoot = saved.atRoot;
      this.following = saved.following;
    }
  }

  nextSeq(): number {
    return ++this.seq;
  }

  /** The PowerShell parser, loaded on first use; null when the host cannot load it. */
  powershell(): Promise<TreeParser | null> {
    this.parser ??= this.deps.parsers.loadPowerShell().then(
      (p) => p as unknown as TreeParser,
      () => null,
    );
    return this.parser;
  }

  /** The checks before a text is read, and the read state it sets; false: do not read it. */
  private prepare(item: PendingText): boolean {
    const { maxDepth, maxTextLength } = this.deps.settings;
    if (item.depth > maxDepth) {
      this.report('too-deep', `nested deeper than ${String(maxDepth)} levels`, item.text);
      return false;
    }
    if (item.text.length > maxTextLength) {
      this.report('too-long', `longer than ${String(maxTextLength)} characters`, item.text);
      return false;
    }
    if (findHiddenChars(item.text, item.shell).some((h) => !h.quoted)) {
      this.report('hidden-characters', 'an invisible character outside quotes', item.text);
    }
    const outer = item.outer ?? null;
    this.outers = outer === null ? [] : [...(outer.outers ?? []), outer];
    this.atRoot = item.depth === 0 && outer === null && item.wrappers.length === 0;
    if (GIT_REPO_ENV.test(item.text)) this.gitEnv = true;
    if (/\bCDPATH\s*=/.test(item.text)) this.cdPath = true;
    if (GIT_CONFIG_ENV.test(item.text) && /\bgit\b/i.test(item.text)) {
      this.report('git-config-env', 'sets git config through the environment', item.text);
    }
    if (!this.atRoot) this.nestedTexts.push({ text: item.text, shell: item.shell });
    return true;
  }

  async read(item: PendingText): Promise<void> {
    if (!this.prepare(item)) return;
    if (item.shell === 'bash') readBash(this, item);
    else if (item.shell === 'cmd') readCmd(this, item);
    else {
      const parser = await this.powershell();
      if (parser === null) {
        this.report('no-parser', 'the PowerShell parser could not be loaded', item.text);
        return;
      }
      readPowerShell(this, item, parser);
    }
  }
}

/** `cmd` reads a package script, which npm runs with cmd.exe on Windows (Task 8). */
export async function readCommand(input: {
  text: string;
  shell: ShellKind;
  cwd: string;
  deps: ReaderDeps;
}): Promise<ReadResult> {
  const reading = new Reading(input.deps);
  reading.queue.push({
    text: input.text,
    shell: input.shell,
    depth: 0,
    cwd: newCwdState(input.cwd),
    wrappers: [],
  });
  for (let item = reading.queue.shift(); item !== undefined; item = reading.queue.shift()) {
    try {
      await reading.read(item);
    } catch (error) {
      // A parser or walker failure never escapes: the text is unreadable, earlier calls stay.
      const message = error instanceof Error ? error.message : String(error);
      reading.report('parse-error', `the reader failed: ${message}`, item.text);
    }
  }
  return {
    calls: reading.calls,
    unreadable: reading.unreadable,
    hidden: findHiddenChars(input.text, input.shell),
    nested: reading.nestedTexts,
  };
}
