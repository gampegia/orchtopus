// What a case keeps in app memory only (spec 3.5): the full display text, the tool input where
// it is still needed, the decision with its free text, and the askers waiting on it. Never
// logged. Bounded: a final case drops everything but the decision once nobody waits, and a
// case keeps at most MAX_ASKERS askers.
import type { CaseState, Decision } from '../../shared/cases';
import type { AskerVia } from '../../shared/events';

/** O: askers one case keeps (guard and check of one call, plus re-sends); the oldest goes. */
export const MAX_ASKERS = 8;

export interface Asker {
  via: AskerVia;
  toolUseId: string | null;
  deadlineAt: string;
}

export interface CaseMemory {
  /** The full display text (command, edit target); never logged. */
  text: string | null;
  /** Kept only where it is read again: a question's answer, a danger check to repeat. */
  input: unknown;
  /** The decision with its free text (the deny note); the log keeps only its hash. */
  decision: Decision | null;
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
   * Frees what a case no longer needs: everything once it is `closed-elsewhere` or unknown;
   * text, input and askers once it is `decided` and nobody waits (the decision stays for the
   * deny window).
   */
  prune(caseId: string, state: CaseState | undefined): void;
  /**
   * `prune` for every case in memory, after dropping askers whose deadline passed by `now`
   * (Task 5b's sweep calls it).
   */
  pruneAll(stateOf: (caseId: string) => CaseState | undefined, now?: Date): void;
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
    if (state === undefined || state === 'closed-elsewhere') {
      memory.delete(caseId);
      return;
    }
    if (state !== 'decided' || mem.askers.size > 0) return;
    if (mem.decision === null) {
      memory.delete(caseId);
      return;
    }
    mem.text = null;
    mem.input = undefined;
  };
  return {
    get: (caseId) => memory.get(caseId),
    of,
    set: (caseId, mem) => {
      memory.set(caseId, mem);
    },
    addAsker: (caseId, nonce, asker) => {
      const askers = of(caseId).askers;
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
      for (const [caseId, mem] of [...memory.entries()]) {
        if (now !== undefined) {
          for (const [nonce, asker] of [...mem.askers]) {
            if (Date.parse(asker.deadlineAt) <= now.getTime()) mem.askers.delete(nonce);
          }
        }
        prune(caseId, stateOf(caseId));
      }
    },
    size: () => memory.size,
  };
}
