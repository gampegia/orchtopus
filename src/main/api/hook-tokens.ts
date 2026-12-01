// Per-session hook tokens (spec 1.2, 5.1): one token per Orchtopus session in
// `<state>\secret\hook-<session id>`, made at session start and deleted with the session. After a
// restart the tokens are read back from their files; they are never stored in state.db.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { HOOK_TOKEN_PATTERN } from '../../shared/capabilities';
import { hookTokenFile, type DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';

/** The session ids whose token could not be loaded or written. */
export interface TokenBatchResult {
  failed: string[];
}

export interface HookTokens {
  /** Makes a new token for the session, writes its file and returns it. */
  issue(sessionId: string): Promise<string>;
  /** Deletes the session's token file and forgets the token. */
  revoke(sessionId: string): Promise<void>;
  /**
   * After a restart: reads the existing token files and issues the missing (or damaged) ones.
   * One session failing (unsafe id, unreadable file) never stops the others; it is reported.
   */
  load(sessionIds: readonly string[]): Promise<TokenBatchResult>;
  /** Gives every session a new token (after the secret folder was recreated); as `load`. */
  rewriteAll(sessionIds: readonly string[]): Promise<TokenBatchResult>;
  /** The session a presented token belongs to, or null. Compares against every token. */
  sessionFor(presented: string | null): string | null;
}

async function readToken(file: string): Promise<string | null> {
  try {
    const text = await readFile(file, 'utf8');
    return HOOK_TOKEN_PATTERN.test(text) ? text : null;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
}

/** Runs `fn` for each id; a failing id is collected and the rest go on. */
async function eachSession(
  sessionIds: readonly string[],
  fn: (id: string) => Promise<unknown>,
): Promise<TokenBatchResult> {
  const failed: string[] = [];
  for (const id of sessionIds) {
    try {
      await fn(id);
    } catch {
      failed.push(id);
    }
  }
  return { failed };
}

export function createHookTokens(deps: { paths: DataPaths }): HookTokens {
  const { paths } = deps;
  /** Session id → token bytes. */
  const tokens = new Map<string, Buffer>();

  const issue = async (sessionId: string): Promise<string> => {
    // Throws for an unsafe id before anything is written.
    const file = hookTokenFile(paths, sessionId);
    const token = randomBytes(32).toString('hex');
    // prepareSecretFolder has normally made the folder with its ACL; this only covers a start
    // that has not run it.
    await mkdir(paths.secretDir, { recursive: true });
    await writeFileAtomic(file, token);
    tokens.set(sessionId, Buffer.from(token, 'utf8'));
    return token;
  };

  return {
    issue,
    revoke: async (sessionId) => {
      const file = hookTokenFile(paths, sessionId);
      tokens.delete(sessionId);
      await rm(file, { force: true });
    },
    load: (sessionIds) =>
      eachSession(sessionIds, async (id) => {
        const stored = await readToken(hookTokenFile(paths, id));
        if (stored === null) await issue(id);
        else tokens.set(id, Buffer.from(stored, 'utf8'));
      }),
    rewriteAll: (sessionIds) => eachSession(sessionIds, issue),
    sessionFor: (presented) => {
      if (presented === null || !HOOK_TOKEN_PATTERN.test(presented)) return null;
      const candidate = Buffer.from(presented, 'utf8');
      let found: string | null = null;
      // No early exit: every token is compared, so the time does not tell which one matched.
      for (const [id, token] of tokens) {
        if (token.length === candidate.length && timingSafeEqual(token, candidate)) found = id;
      }
      return found;
    },
  };
}
