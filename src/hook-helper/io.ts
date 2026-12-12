// What a helper run gets from the outside world. `main()` in index.ts fills every field with
// the real thing; tests inject a fake app transport and a fake clock.
import type { Classify } from '../shared/cases';
import type { ParserHost } from '../shared/detector/types';
import type { GetFn, PostFn } from './transport';

export interface HelperIo {
  argv: string[];
  stdin: string;
  /** The process environment; the helper reads only ORCHTOPUS_STATE and ORCHTOPUS_SESSION. */
  env: Readonly<Record<string, string | undefined>>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** A fresh random nonce: 32 lowercase hex characters. */
  nonce: () => string;
  get: GetFn;
  post: PostFn;
  /** Reads a UTF-8 text file; throws when it cannot. */
  readFile: (path: string) => string;
  /** Loads the detector. Called lazily, so `state`, `ask` and `verify` never parse it. */
  classify: () => Promise<Classify>;
  /** PowerShell parser host, shared lazily by PR block and detector when run in the process. */
  parsers?: ParserHost;
  /**
   * Prints the status text at once, before the POST. When given, the result's stdout is
   * empty, so a hanging API never holds the status line back.
   */
  write?: (text: string) => void;
}

/** Exit 2 blocks the call in Claude Code (PreToolUse, PreSkillShellCommand) whatever `onFailure` says. */
export const BLOCK_EXIT = 2;

/**
 * A 4xx answer of the app is final (401 and 403: the token or the session is refused): what it
 * refused is never spooled. Spooling is only for an app that cannot be reached and for 5xx.
 */
export function isRefusal(status: number): boolean {
  return status >= 400 && status < 500;
}

export interface HelperResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
}
