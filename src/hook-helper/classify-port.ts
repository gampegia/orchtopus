// Where the helper gets its dangerous-command verdict. `loadClassify` is the port Task 20
// fills with the detector; until then it passes everything, and `check` relies on the local PR
// block. Every failure (loader, detector, a value that is not a verdict) becomes a hold with
// `unreadable-command`, so a broken detector never lets a call pass unseen.
import { sessionFiles, type StatePaths } from '../main/data-folder';
import type { Classify, ClassifyInput, Verdict } from '../shared/cases';
import { isSafeId } from '../shared/state-layout';
import { child, parseObject } from './input';
import type { HelperIo } from './io';

/** The detector. A stub that passes everything until Task 20 replaces this body. */
export function loadClassify(): Promise<Classify> {
  return Promise.resolve(() => Promise.resolve({ kind: 'pass' }));
}

export const UNREADABLE_VERDICT: Verdict = { kind: 'hold', ruleIds: ['unreadable-command'] };

/**
 * The fields of `<state>\sessions\<id>\context.json` (written by Task 11) the helper uses now.
 * The file also holds `gitExe`, `hooksDir`, `home`, `dataDir`, `ruleSettings` and the accepted
 * project rules, which Task 20a wires into the detector.
 */
export interface SessionContext {
  worktree: string | null;
  projectId: string | null;
  protectedBranches: string[] | null;
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? [...value]
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The session's context, or null when the id is unsafe or the file is missing or damaged. */
export function readSessionContext(
  io: HelperIo,
  paths: StatePaths,
  sessionId: string,
): SessionContext | null {
  if (!isSafeId(sessionId)) return null;
  let raw: string;
  try {
    raw = io.readFile(sessionFiles(paths, sessionId).context);
  } catch {
    return null;
  }
  const value = parseObject(raw);
  if (value === null || value['v'] !== 1) return null;
  return {
    worktree: text(child(value, 'worktree')),
    projectId: text(child(value, 'projectId')),
    protectedBranches: stringList(child(value, 'protectedBranches')),
  };
}

/** What the helper passes to the detector: `ClassifyInput` plus the protected branches. */
export type HelperClassifyInput = ClassifyInput & { protectedBranches: string[] };

function isVerdict(value: unknown): value is Verdict {
  switch (child(value, 'kind')) {
    case 'pass':
      return true;
    case 'hold':
      return stringList(child(value, 'ruleIds')) !== null;
    case 'hard-block':
      return (
        typeof child(value, 'ruleId') === 'string' && typeof child(value, 'reason') === 'string'
      );
    default:
      return false;
  }
}

/** Runs the detector; any failure or a non-verdict is `UNREADABLE_VERDICT`. */
export async function classifyCall(io: HelperIo, input: HelperClassifyInput): Promise<Verdict> {
  try {
    const classify = await io.classify();
    const verdict: unknown = await classify(input);
    return isVerdict(verdict) ? verdict : UNREADABLE_VERDICT;
  } catch {
    return UNREADABLE_VERDICT;
  }
}

/** Fills the missing fields from the context; without one the worktree is the cwd. */
export function withContext(
  call: { tool: string; input: unknown; cwd: string },
  given: Partial<Pick<HelperClassifyInput, 'worktree' | 'projectId' | 'protectedBranches'>>,
  context: SessionContext | null,
): HelperClassifyInput {
  return {
    tool: call.tool,
    input: call.input,
    cwd: call.cwd,
    worktree: given.worktree ?? context?.worktree ?? call.cwd,
    projectId: given.projectId ?? context?.projectId ?? '',
    protectedBranches: given.protectedBranches ?? context?.protectedBranches ?? [],
  };
}
