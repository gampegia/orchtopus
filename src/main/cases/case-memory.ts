// What a case keeps in app memory only (spec 3.5): the full display text, the tool input where
// it is still needed, the decision with its free text, and the askers waiting on it. Never
// logged. Bounded: a final case drops everything but the decision once nobody waits, and a
// case keeps at most MAX_ASKERS askers.
import type { AnswerPollResponse } from '../../shared/api-types';
import type { CaseState, Decision } from '../../shared/cases';
import type { AskerVia } from '../../shared/events';
import type { BlastResult } from '../danger/blast';

/** O: askers one case keeps (guard and check of one call, plus re-sends); the oldest goes. */
export const MAX_ASKERS = 8;

export interface Asker {
  via: AskerVia;
  toolUseId: string | null;
  deadlineAt: string;
  /** The final answer this asker got; a repeated poll gets it again (lost response). */
  answer?: AnswerPollResponse;
}

export interface CaseMemory {
  /** The full display text (command, edit target); never logged. */
  text: string | null;
  /** Kept only where it is read again: a question's answer, a danger check to repeat. */
  input: unknown;
  /** The decision with its free text (the deny note); the log keeps only its hash. */
  decision: Decision | null;
  /** Memory-only `Stop.last_assistant_message` for text questions (never logged). */
  lastAssistantMessage?: string | null;
  /** Computed blast radius while the command remains in memory, or 'pending' while running. */
  blast?: 'pending' | BlastResult;
  /** A decision was refused because the wait had ended (A7); an asker that joins clears it. */
  waitEnded?: boolean;
  askers: Map<string, Asker>;
}

export interface CaseMemories {
  get(caseId: string): CaseMemory | undefined;
  /** The memory of a case, made empty when it has none. */
  of(caseId: string): CaseMemory;
  set(caseId: string, mem: CaseMemory): void;
  /** Adds or refreshes an asker; the oldest goes beyond MAX_ASKERS. */
  addAsker(caseId: string, nonce: string, asker: Asker): void;
  /**
   * Frees what a case no longer needs. Unknown: everything. `decided` or `closed-elsewhere`
   * once no asker waits for its answer: text and input (a decided case keeps its decision for
   * the deny window); answered askers stay until their deadline, so a repeated poll gets the
   * same answer. The entry goes once nothing is left.
   */
  prune(caseId: string, state: CaseState | undefined): void;
  /**
   * `prune` for every case in memory, after dropping askers whose deadline passed by `now`
   * (Task 5b's sweep calls it). Returns the ids whose memory changed in a way the case view
   * shows (text, blast radius, deadline): the stream must publish the view again.
   */
  pruneAll(stateOf: (caseId: string) => CaseState | undefined, now?: Date): string[];
  /** How many cases have memory. */
  size(): number;
}

export function createCaseMemories(): CaseMemories {
  const memory = new Map<string, CaseMemory>();
  const of = (caseId: string): CaseMemory => {
    let mem = memory.get(caseId);
    if (!mem) {
      mem = { text: null, input: undefined, decision: null, askers: new Map() };
      memory.set(caseId, mem);
    }
    return mem;
  };
  const prune = (caseId: string, state: CaseState | undefined): void => {
    const mem = memory.get(caseId);
    if (!mem) return;
    if (state === undefined) {
      memory.delete(caseId);
      return;
    }
    if (state !== 'decided' && state !== 'closed-elsewhere') return;
    // An asker still waiting must get its final answer, not 'unknown'.
    if ([...mem.askers.values()].some((a) => a.answer === undefined)) return;
    mem.text = null;
    mem.input = undefined;
    delete mem.lastAssistantMessage;
    delete mem.blast;
    // Only a decided case needs its decision again (the deny window).
    if (state === 'closed-elsewhere') mem.decision = null;
    if (mem.decision === null && mem.askers.size === 0) memory.delete(caseId);
  };
  return {
    get: (caseId) => memory.get(caseId),
    of,
    set: (caseId, mem) => {
      memory.set(caseId, mem);
    },
    addAsker: (caseId, nonce, asker) => {
      const mem = of(caseId);
      delete mem.waitEnded;
      const askers = mem.askers;
      askers.delete(nonce);
      askers.set(nonce, asker);
      while (askers.size > MAX_ASKERS) {
        const oldest = askers.keys().next().value;
        if (oldest === undefined) break;
        askers.delete(oldest);
      }
    },
    prune,
    pruneAll: (stateOf, now) => {
      const changed: string[] = [];
      for (const [caseId, mem] of [...memory.entries()]) {
        const shown = (): string =>
          JSON.stringify([
            mem.text !== null,
            mem.blast !== undefined,
            mem.lastAssistantMessage !== undefined,
            [...mem.askers.values()].map((a) => a.deadlineAt),
          ]);
        const before = shown();
        if (now !== undefined) {
          for (const [nonce, asker] of [...mem.askers]) {
            if (Date.parse(asker.deadlineAt) <= now.getTime()) mem.askers.delete(nonce);
          }
        }
        prune(caseId, stateOf(caseId));
        if (shown() !== before) changed.push(caseId);
      }
      return changed;
    },
    size: () => memory.size,
  };
}
