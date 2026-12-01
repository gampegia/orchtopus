// Per-session hook tokens (spec 1.2, 5.1): one token per Orchtopus session in
// `<state>\secret\hook-<session id>`, made at session start and deleted with the session. After a
// restart the tokens are read back from their files; they are never stored in state.db.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { HOOK_TOKEN_PATTERN } from '../../shared/capabilities';
import { hookTokenFile, type DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';

export interface HookTokens {
  /** Makes a new token for the session, writes its file and returns it. */
  issue(sessionId: string): Promise<string>;
  /** Deletes the session's token file and forgets the token. */
  revoke(sessionId: string): Promise<void>;
  /** After a restart: reads the existing token files and issues the missing (or damaged) ones. */
  load(sessionIds: readonly string[]): Promise<void>;
  /** Gives every session a new token (after the secret folder was recreated). */
  rewriteAll(sessionIds: readonly string[]): Promise<void>;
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
    load: async (sessionIds) => {
      // Every id is checked before any file is read or written.
      const files = sessionIds.map((id) => [id, hookTokenFile(paths, id)] as const);
      for (const [id, file] of files) {
        const stored = await readToken(file);
        if (stored === null) await issue(id);
        else tokens.set(id, Buffer.from(stored, 'utf8'));
      }
    },
    rewriteAll: async (sessionIds) => {
      for (const id of sessionIds) hookTokenFile(paths, id);
      for (const id of sessionIds) await issue(id);
    },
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
