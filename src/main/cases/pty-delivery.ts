// Types a decision into a session as the user's own turn (spec 1.5): only when `agents` shows
// `status` `idle`, no dialog is open and nobody typed in the attached terminal for
// PTY_TYPING_PAUSE_S. One turn per session at a time; it is confirmed only by the
// `UserPromptSubmit` whose prompt hash is the typed text's. Nothing here survives a restart:
// a delivery still waiting then is never typed on its own (the case service marks it).
import { sha256Hex } from '../../shared/hash';
import type { ObservedTriple } from '../sessions/state-rules';
import { PTY_TYPING_PAUSE_S } from '../timings';
import type { PtyDelivery } from './types';

export interface PtyDeliveryDeps {
  now: () => number;
  observed(sessionId: string): ObservedTriple | 'missing' | 'unknown';
  lastKeystrokeAt(sessionId: string): number | null;
  /** Writes into the session's terminal; Task 20 builds it on `AgentAdapter.attach`. */
  write(sessionId: string, text: string): Promise<void>;
}

/** O: prompt hashes kept per session as Orchtopus's own (a few per case; the oldest goes). */
export const OWN_PROMPTS_MAX = 64;
/** The key that submits a typed turn. */
const ENTER = '\r';

interface Pending {
  caseId: string;
  sessionId: string;
  text: string;
  sha: string;
  /** `queued`: not typed yet; `typing`: the write runs; `typed`: waits for its confirmation. */
  step: 'queued' | 'typing' | 'typed';
}

export function createPtyDelivery(deps: PtyDeliveryDeps): PtyDelivery {
  const pending = new Map<string, Pending>();
  const own = new Map<string, string[]>();

  const remember = (sessionId: string, sha: string): void => {
    const list = own.get(sessionId) ?? [];
    if (!list.includes(sha)) list.push(sha);
    while (list.length > OWN_PROMPTS_MAX) list.shift();
    own.set(sessionId, list);
  };

  const mayType = (sessionId: string): boolean => {
    const seen = deps.observed(sessionId);
    // Unknown or missing: never type blind.
    if (typeof seen !== 'object') return false;
    if (seen.status !== 'idle' || seen.state === 'blocked' || seen.waitingFor !== null) {
      return false;
    }
    const key = deps.lastKeystrokeAt(sessionId);
    return key === null || deps.now() - key >= PTY_TYPING_PAUSE_S * 1000;
  };

  const type = (p: Pending): void => {
    p.step = 'typing';
    // Known as our own before the prompt can arrive, so it never counts as the user's turn.
    remember(p.sessionId, p.sha);
    deps.write(p.sessionId, p.text + ENTER).then(
      () => {
        if (pending.get(p.caseId) === p) p.step = 'typed';
      },
      () => {
        // Nothing was typed (the terminal went away): try again on a later tick.
        if (pending.get(p.caseId) === p) p.step = 'queued';
      },
    );
  };

  return {
    enqueue: (caseId, sessionId, text) => {
      // Keyed by case id while pending: a second enqueue changes nothing.
      if (pending.has(caseId)) return;
      pending.set(caseId, { caseId, sessionId, text, sha: sha256Hex(text), step: 'queued' });
    },
    tick: () => {
      const busy = new Set<string>();
      for (const p of pending.values()) if (p.step !== 'queued') busy.add(p.sessionId);
      for (const p of [...pending.values()]) {
        if (p.step !== 'queued' || busy.has(p.sessionId) || !mayType(p.sessionId)) continue;
        busy.add(p.sessionId);
        type(p);
      }
    },
    onPromptSubmitted: (sessionId, promptSha256) => {
      for (const p of pending.values()) {
        if (p.sessionId === sessionId && p.sha === promptSha256 && p.step !== 'queued') {
          pending.delete(p.caseId);
          return p.caseId;
        }
      }
      return null;
    },
    isOwnPrompt: (sessionId, promptSha256) => own.get(sessionId)?.includes(promptSha256) ?? false,
    drop: (caseId) => {
      pending.delete(caseId);
    },
    isPending: (caseId) => pending.has(caseId),
  };
}
