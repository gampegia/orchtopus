// What a case keeps in app memory only (spec 3.5): the full display text, the tool input, the
// decision with its free text, and the askers waiting on it. Never logged.
import type { Decision } from '../../shared/cases';
import type { AskerVia } from '../../shared/events';

export interface Asker {
  via: AskerVia;
  toolUseId: string | null;
  deadlineAt: string;
}

export interface CaseMemory {
  /** The full display text (command, edit target); never logged. */
  text: string | null;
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
}

export function createCaseMemories(): CaseMemories {
  const memory = new Map<string, CaseMemory>();
  return {
    get: (caseId) => memory.get(caseId),
    of: (caseId) => {
      let mem = memory.get(caseId);
      if (!mem) {
        mem = { text: null, input: undefined, decision: null, askers: new Map() };
        memory.set(caseId, mem);
      }
      return mem;
    },
    set: (caseId, mem) => {
      memory.set(caseId, mem);
    },
  };
}
