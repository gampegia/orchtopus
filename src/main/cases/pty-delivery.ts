// Types a decision into a session as the user's own turn (spec 1.5): only when a fresh `agents`
// entry shows `status` `idle` with no `waitingFor`, no live prompt case of the session is open,
// nobody typed in the attached terminal for PTY_TYPING_PAUSE_S, and the prompt line holds no
// unsent input. The same check runs again right before the keys go out. One turn per session at
// a time; it is confirmed only by the `UserPromptSubmit` whose prompt hash is the typed text's,
// within PTY_CONFIRM_S. Nothing here survives a restart: a delivery still waiting then is never
// typed on its own (the case service marks it).
import { sha256Hex } from '../../shared/hash';
import type { Keystroke } from '../api/routes/terminals';
import type { ObservedTriple } from '../sessions/state-rules';
import { POLL_INTERVAL_MS } from '../sessions/timings';
import { PTY_TYPING_PAUSE_S, SIGNATURE_TTL_S } from '../timings';
import type { PtyDelivery } from './types';

export interface PtyDeliveryDeps {
  now: () => number;
  observed(sessionId: string): ObservedTriple | 'missing' | 'unknown';
  /** When the poll that gave `observed` ended (ms), or null when there was none. */
  observedAt(sessionId: string): number | null;
  /** The last keystroke from the session's attached terminal (`createKeystrokeClock`). */
  lastKeystroke(sessionId: string): Keystroke | null;
  /**
   * True while a held hook request or a terminal prompt of the session waits for an answer
   * (`hasLivePrompt`): typed text would answer it.
   */
  livePrompt(sessionId: string): boolean;
  /**
   * Writes into the session's terminal (the session service's `write`, on `AgentAdapter.attach`).
   * It calls `stillMay` right before the keys go out and rejects without typing when it is false:
   * attaching a terminal takes time, and a prompt may open meanwhile.
   */
  write(sessionId: string, text: string, stillMay: () => boolean): Promise<void>;
}

/** O: prompt hashes kept per session as Orchtopus's own (a few per case; the oldest goes). */
export const OWN_PROMPTS_MAX = 64;
/** O: an `agents` entry older than this is stale: polls run every POLL_INTERVAL_MS. */
export const OBSERVATION_MAX_AGE_MS = 3 * POLL_INTERVAL_MS;
/** O: the PTY confirm window (lead decision): a typed turn not confirmed by then is dropped. */
export const PTY_CONFIRM_S = SIGNATURE_TTL_S;
/** The key that submits a typed turn. */
const ENTER = '\r';

interface Pending {
  caseId: string;
  sessionId: string;
  text: string;
  sha: string;
  /** `queued`: not typed yet; `typing`: the write runs; `typed`: waits for its confirmation. */
  step: 'queued' | 'typing' | 'typed';
  /** When typing started (ms); the confirm window counts from here. */
  startedAt: number;
}

export function createPtyDelivery(deps: PtyDeliveryDeps): PtyDelivery {
  const pending = new Map<string, Pending>();
  const own = new Map<string, string[]>();
  /** When the user's own last prompt arrived (ms): our typed turns do not count (X12). */
  const userPromptAt = new Map<string, number>();
  /** When a typed turn was dropped unconfirmed: its text may still sit on the line (X13). */
  const droppedAt = new Map<string, number>();
  const isOwn = (sessionId: string, sha: string): boolean =>
    own.get(sessionId)?.includes(sha) ?? false;

  const remember = (sessionId: string, sha: string): void => {
    const list = own.get(sessionId) ?? [];
    if (!list.includes(sha)) list.push(sha);
    while (list.length > OWN_PROMPTS_MAX) list.shift();
    own.set(sessionId, list);
  };

  /**
   * True when the prompt line is empty as far as we can tell. It may hold unsent text since the
   * last `other` keystroke and since a typed turn was dropped unconfirmed; a lone Enter or
   * Ctrl+C after that, or a prompt of the user's own, clears it. Otherwise our Enter would send
   * that text (fail closed).
   */
  const lineClean = (sessionId: string, key: Keystroke | null): boolean => {
    let dirtyAt = key?.kind === 'other' ? key.at : null;
    const dropped = droppedAt.get(sessionId);
    const keyClears = key !== null && key.kind !== 'other';
    if (dropped !== undefined && !(keyClears && key.at >= dropped)) {
      dirtyAt = Math.max(dirtyAt ?? dropped, dropped);
    }
    const prompt = userPromptAt.get(sessionId);
    const clean = dirtyAt === null || (prompt !== undefined && prompt >= dirtyAt);
    if (clean) droppedAt.delete(sessionId);
    return clean;
  };

  const mayType = (sessionId: string): boolean => {
    const seen = deps.observed(sessionId);
    // Unknown or missing: never type blind.
    if (typeof seen !== 'object') return false;
    // A stale entry may hide a prompt that opened since (a slow or failing poll).
    const at = deps.observedAt(sessionId);
    if (at === null || deps.now() - at > OBSERVATION_MAX_AGE_MS) return false;
    // Every terminal prompt Claude Code shows (permission, question, dialog) reports `status`
    // `waiting`, and a held danger call `busy`. `blocked / idle` is a turn that ended asking the
    // user (a parked turn ends so, F7): its prompt line takes a new turn, so `state` is not read.
    if (seen.status !== 'idle' || seen.waitingFor !== null) return false;
    // A stale `idle` must not let our Enter answer a prompt the app knows is open.
    if (deps.livePrompt(sessionId)) return false;
    const key = deps.lastKeystroke(sessionId);
    if (key !== null && deps.now() - key.at < PTY_TYPING_PAUSE_S * 1000) return false;
    return lineClean(sessionId, key);
  };

  const type = (p: Pending): void => {
    p.step = 'typing';
    p.startedAt = deps.now();
    // Known as our own before the prompt can arrive, so it never counts as the user's turn.
    remember(p.sessionId, p.sha);
    const back = (): void => {
      // Nothing was typed (the terminal went away, or `stillMay` said no): try again later.
      if (pending.get(p.caseId) === p) p.step = 'queued';
    };
    let written: Promise<void>;
    try {
      // A turn dropped while the attach hangs (past PTY_CONFIRM_S) is never typed late.
      written = deps.write(
        p.sessionId,
        p.text + ENTER,
        () => pending.get(p.caseId) === p && mayType(p.sessionId),
      );
    } catch {
      back();
      return;
    }
    written.then(() => {
      if (pending.get(p.caseId) === p && p.step === 'typing') p.step = 'typed';
    }, back);
  };

  return {
    enqueue: (caseId, sessionId, text) => {
      // Keyed by case id while pending: a second enqueue changes nothing.
      if (pending.has(caseId)) return;
      pending.set(caseId, {
        caseId,
        sessionId,
        text,
        sha: sha256Hex(text),
        step: 'queued',
        startedAt: 0,
      });
    },
    tick: () => {
      // A turn not confirmed in time is dropped: the session's lane is free again.
      const late: string[] = [];
      for (const p of [...pending.values()]) {
        if (p.step !== 'queued' && deps.now() - p.startedAt >= PTY_CONFIRM_S * 1000) {
          pending.delete(p.caseId);
          droppedAt.set(p.sessionId, deps.now());
          late.push(p.caseId);
        }
      }
      const busy = new Set<string>();
      for (const p of pending.values()) if (p.step !== 'queued') busy.add(p.sessionId);
      for (const p of [...pending.values()]) {
        if (p.step !== 'queued' || busy.has(p.sessionId) || !mayType(p.sessionId)) continue;
        busy.add(p.sessionId);
        type(p);
      }
      return late;
    },
    onPromptSubmitted: (sessionId, promptSha256) => {
      if (!isOwn(sessionId, promptSha256)) userPromptAt.set(sessionId, deps.now());
      for (const p of pending.values()) {
        if (p.sessionId === sessionId && p.sha === promptSha256 && p.step !== 'queued') {
          pending.delete(p.caseId);
          return p.caseId;
        }
      }
      return null;
    },
    isOwnPrompt: isOwn,
    drop: (caseId, options) => {
      const p = pending.get(caseId);
      if (!p || (options?.queuedOnly === true && p.step !== 'queued')) return false;
      pending.delete(caseId);
      return true;
    },
    isPending: (caseId) => pending.has(caseId),
    stage: (caseId) => pending.get(caseId)?.step ?? null,
  };
}
