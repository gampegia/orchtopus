// The card of a case (`CaseView`) and the card facts taken from a tool call: display text,
// title, questions and the suggested rule (spec 1.5, 2.6, 3.5, 4).
import type { CaseView, DeliveryState, OpenCaseRequest, Question } from '../../shared/api-types';
import { canonicalJson } from '../../shared/canonical-json';
import type { CaseKind, CaseState, CloseSignal } from '../../shared/cases';
import { showHidden } from '../../shared/hidden-chars';
import { redact } from '../../shared/redact';
import { SHELL_TOOLS } from '../../shared/tool-input';
import { capText } from '../../shared/wire-values';
import type { Db } from '../store/db';
import { getSession, listProjects, type CaseRow, type SessionRow } from '../store/projections';
import type { CaseMemories } from './case-memory';
import { ruleOfSuggestion } from './hook-output';
import { isReleaseExpired, type Releases } from './releases';
import type { StoredFacts } from './types';

const EDIT_TOOLS: readonly string[] = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
/** Caps of the question facts in `case.opened` (O: room for a real question, not a document). */
export const QUESTIONS_MAX = 10;
export const OPTIONS_MAX = 20;
export const QUESTION_TEXT_MAX = 1000;
export const LABEL_MAX = 200;
/** The card text of a danger case whose full command was lost to a restart (spec 3.5). */
export const HIDDEN_AFTER_RESTART =
  'The full command is kept only in memory, so details are hidden after a restart.';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringField(input: unknown, key: string): string | null {
  const value = isRecord(input) ? input[key] : undefined;
  return typeof value === 'string' ? value : null;
}

/** The command text of a shell call, or null for another tool. */
export function shellCommand(tool: string, input: unknown): string | null {
  return SHELL_TOOLS.includes(tool) ? stringField(input, 'command') : null;
}

/**
 * What the card shows as the call: the command, the edit target, or the input as JSON, cut at
 * `max`. A stored row passes `Infinity` and cuts after `redact`, so a token across the cut is
 * never stored half-redacted.
 */
export function displayText(tool: string, input: unknown, max = 4096): string | null {
  if (SHELL_TOOLS.includes(tool)) return stringField(input, 'command');
  if (EDIT_TOOLS.includes(tool)) {
    return stringField(input, 'file_path') ?? stringField(input, 'notebook_path');
  }
  if (tool === 'AskUserQuestion') return null;
  try {
    const json = canonicalJson(input);
    return max === Infinity ? json : capText(json, max);
  } catch {
    return null;
  }
}

export function titleOf(kind: CaseKind, tool: string, questions: Question[] | null): string {
  if (kind === 'danger') {
    return SHELL_TOOLS.includes(tool) ? 'Dangerous command' : 'Protected file change';
  }
  if (kind === 'question') return redact(questions?.[0]?.header ?? 'Question');
  return `${tool} needs permission`;
}

/** Redacted, then cut to `max` code units with the truncation marker. */
function cardText(text: string, max: number): string {
  return capText(redact(text), max);
}

/** The questions of an `AskUserQuestion` input (K7 shape), redacted and capped, or null. */
export function questionsOf(input: unknown): Question[] | null {
  const list = isRecord(input) ? input['questions'] : undefined;
  if (!Array.isArray(list) || list.length === 0) return null;
  const out: Question[] = [];
  for (const q of list.slice(0, QUESTIONS_MAX)) {
    if (!isRecord(q) || typeof q['question'] !== 'string' || !Array.isArray(q['options'])) {
      return null;
    }
    const options = q['options'].slice(0, OPTIONS_MAX).flatMap((o) =>
      isRecord(o) && typeof o['label'] === 'string'
        ? [
            {
              label: cardText(o['label'], LABEL_MAX),
              description: cardText(
                typeof o['description'] === 'string' ? o['description'] : '',
                QUESTION_TEXT_MAX,
              ),
            },
          ]
        : [],
    );
    out.push({
      question: cardText(q['question'], QUESTION_TEXT_MAX),
      header: cardText(typeof q['header'] === 'string' ? q['header'] : '', LABEL_MAX),
      options,
      multiSelect: q['multiSelect'] === true,
    });
  }
  return out;
}

/**
 * How a permission or question card ended in the terminal (spec 4.2, F5): `PostToolUse` means
 * the tool ran, so a terminal Yes; leaving `blocked / waiting` is a terminal answer whose
 * direction the log does not keep. Other signals (a closed request may be Claude Code's own
 * timeout) give null and the card reads "Closed elsewhere".
 */
export function closedTextOf(
  kind: CaseKind,
  state: CaseState,
  signal: CloseSignal | null,
): string | null {
  if (state !== 'closed-elsewhere' || (kind !== 'permission' && kind !== 'question')) return null;
  if (signal === 'tool-finished') {
    return kind === 'permission' ? 'Allowed in the terminal' : 'Answered in the terminal';
  }
  return signal === 'terminal-answer' ? 'Answered in the terminal' : null;
}

/** Spec 2.6: the first `addRules` suggestion, else the exact rule; none in auto mode. */
export function suggestedRuleOf(req: OpenCaseRequest, session: SessionRow): string | null {
  if (req.kind !== 'permission' || session.mode === 'auto') return null;
  const suggested = ruleOfSuggestion(req.permissionSuggestions);
  if (suggested !== null) return suggested;
  const command = shellCommand(req.tool, req.input);
  return command === null ? null : `${req.tool}(${command})`;
}

export interface ViewContext {
  db: Db;
  clock: () => Date;
  memory: CaseMemories;
  releases: Releases;
  blastSummary?: ((caseId: string) => string | null) | undefined;
  /** How the decision reaches the session; without it, `delivered` or `none` from the row. */
  deliveryState?: ((row: CaseRow) => DeliveryState) | undefined;
}

export function caseView(ctx: ViewContext, row: CaseRow): CaseView {
  const mem = ctx.memory.get(row.id);
  const facts = row.facts as StoredFacts;
  const session = getSession(ctx.db, row.sessionId);
  const projectId = row.projectId ?? session?.projectId ?? '';
  const project = listProjects(ctx.db).find((p) => p.id === projectId);
  const fullText = mem?.text ?? null;
  const shown = fullText ?? row.text;
  const release = ctx.releases.latestOfCase(row.id);
  const releaseExpired = release !== undefined && isReleaseExpired(release, ctx.clock());
  const deadlines = [...(mem?.askers.values() ?? [])].map((a) => a.deadlineAt).sort();
  const blast = mem?.blast !== undefined && mem.blast !== 'pending' ? mem.blast : undefined;
  let blastRadius: CaseView['blastRadius'] = null;
  if (row.kind === 'danger') {
    if (fullText === null) {
      blastRadius = {
        status: 'unavailable',
        summary: null,
        atLeast: false,
        reason: HIDDEN_AFTER_RESTART,
      };
    } else if (blast !== undefined) {
      blastRadius = {
        status: blast.whyMissing !== null && blast.summary === null ? 'unavailable' : 'ready',
        summary: blast.summary,
        atLeast: blast.labels.includes('at-least'),
        reason: blast.whyMissing,
      };
    } else {
      const summary = ctx.blastSummary?.(row.id) ?? null;
      blastRadius = {
        status: summary === null ? 'pending' : 'ready',
        summary,
        atLeast: false,
        reason: null,
      };
    }
  }
  return {
    id: row.id,
    sessionId: row.sessionId,
    sessionTask: session?.task ?? '',
    projectId,
    projectName: project?.name ?? projectId,
    kind: row.kind,
    state: row.state,
    toolName: row.toolName,
    title: row.facts.title,
    description: row.facts.description,
    command: shown === null ? null : showHidden(shown).text,
    commandIsRedacted: fullText === null && row.text !== null,
    cwd: row.cwd,
    ruleIds: row.facts.ruleIds,
    category: row.facts.category,
    outsideWorktree:
      row.facts.outsideWorktree || (blast?.labels.includes('outside-worktree') ?? false),
    hiddenCharCount: row.facts.hiddenCharCount,
    identicalCount: row.identicalCount,
    retryCount: row.retryCount,
    openedAt: row.openedAt,
    waitUntil: row.state === 'open' ? (deadlines.at(-1) ?? row.facts.waitUntil) : null,
    answerInTerminal: row.state === 'open' && mem?.waitEnded === true,
    terminalOnly: facts.terminalOnly === true,
    counted: row.counted,
    release: release
      ? { state: releaseExpired ? 'expired' : release.state, expiresAt: release.expiresAt }
      : null,
    deliveryState: ctx.deliveryState?.(row) ?? (row.deliveredAt === null ? 'none' : 'delivered'),
    blastRadius,
    questions: row.facts.questions,
    lastAssistantMessage:
      mem?.lastAssistantMessage === undefined || mem.lastAssistantMessage === null
        ? null
        : redact(mem.lastAssistantMessage),
    suggestedRule: row.facts.suggestedRule,
    alwaysAllowRefusal: facts.alwaysAllowRefusal ?? null,
    stall: facts.stall ?? null,
    pauseLimits: facts.pauseLimits ?? null,
    closedText: closedTextOf(row.kind, row.state, row.closeSignal),
    closedAt:
      row.state === 'decided'
        ? row.decidedAt
        : row.state === 'closed-elsewhere'
          ? row.updatedAt
          : null,
    shellFlags: row.facts.shellFlags,
  };
}
