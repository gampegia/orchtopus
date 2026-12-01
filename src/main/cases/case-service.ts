// The case service (spec section 1, 2.2): every thing that needs the user is one case. Cases are
// a projection of the event log; this service checks each change against the one transition
// table, logs it, then tells the asker. The full command text and tool input of a case live
// only in this module's memory (spec 3.5); events carry SHA-256 and redacted text.
//
// Task 5a builds open, join, the check order, releases, import of parked records, views and the
// minimum of decide and poll. Tasks 5b (decisions, close signals, restart rules, PTY delivery)
// and 5c (derived cases, rule store, inbox) complete the methods that throw "not implemented".
import { randomUUID } from 'node:crypto';
import type {
  AnswerPollResponse,
  CaseView,
  InboxView,
  NeedsYouCount,
  OpenCaseRequest,
  OpenCaseResponse,
  Question,
  StreamMessage,
} from '../../shared/api-types';
import { canonicalJson } from '../../shared/canonical-json';
import {
  caseKeyString,
  type CaseKind,
  type CaseSignalKind,
  type Classify,
  type Decision,
  type Verdict,
} from '../../shared/cases';
import type {
  AskerVia,
  AuditEntry,
  CaseDecidedPayload,
  CaseFacts,
  CaseOpenedPayload,
  EventPayloads,
  EventType,
} from '../../shared/events';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { showHidden } from '../../shared/hidden-chars';
import { capParkCommand, type ParkRecord } from '../../shared/park-record';
import { redact } from '../../shared/redact';
import { SIGNATURE_TTL_S, type SignedAnswer } from '../../shared/signed-types';
import { shellFlags, SHELL_TOOLS } from '../../shared/tool-input';
import { capText, isIsoTime } from '../../shared/wire-values';
import { HttpError, type Caller } from '../api/router';
import type { Store } from '../store/event-log';
import {
  findCaseByKey,
  getCase,
  getSession,
  lastPromptAt,
  listCases,
  listProjects,
  type CaseRow,
  type RuleRow,
  type SessionRow,
} from '../store/projections';
import { HOLD_DEADLINE_S, HOLD_MS, HOOK_TIMEOUT_S, POLL_S } from '../timings';
import type { DecisionKeys } from './decision-keys';
import {
  answerOutput,
  parkOutput,
  preToolDeny,
  ruleOfSuggestion,
  type HookAnswer,
} from './hook-output';
import { createReleases } from './releases';
import { assertTransition } from './transitions';

/** A signal that can end a case without a decision (spec 4.2); Task 5b handles it. */
export interface CaseSignal {
  origin: 'app' | 'hook';
  sessionId: string;
  kind: CaseSignalKind;
  toolUseId?: string;
}

/** Types a PTY turn into a session when it is safe (spec 1.5); built in Task 5b. */
export interface PtyDelivery {
  enqueue(caseId: string, sessionId: string, text: string): void;
  tick(): void;
  /** The case id whose typed text has this hash, or null. */
  onPromptSubmitted(sessionId: string, promptSha256: string): string | null;
  /** True when Orchtopus typed the prompt with this hash (it never ends a deny window). */
  isOwnPrompt(sessionId: string, promptSha256: string): boolean;
}

/** "Always allow in this project" rules (spec 2.6); built in Task 5c. */
export interface RuleStore {
  add(projectId: string, ruleText: string, caseId: string): RuleRow;
  remove(ruleId: string): void;
  listForProject(projectId: string): string[];
  refusal(
    ruleText: string,
    ctx: { cwd: string; worktree: string; projectId: string },
  ): Promise<string | null>;
}

/**
 * A case the app derives from its own signals (auto-block, auto-paused, stalled, text question,
 * terminal-only; spec 4.1). Task 5c owns this shape and may extend it.
 */
export interface DerivedCaseRequest {
  sessionId: string;
  kind: CaseKind;
  /** Goes into the key's `toolUseId`: `stop:<event id>`, `stall:<time>`, `terminal:<time>`, or the `PermissionDenied` `tool_use_id`. */
  derivedId: string;
  toolName: string | null;
  input: unknown;
  facts: Partial<CaseFacts>;
  counted: boolean;
}

export interface CaseServiceDeps {
  store: Store;
  keys: DecisionKeys;
  clock: () => Date;
  classify: Classify;
  pty: PtyDelivery;
  rules: RuleStore;
  ready: () => boolean;
  publish: (m: StreamMessage) => void;
  audit: (e: AuditEntry) => void;
  blastSummary?: (caseId: string) => string | null;
}

export interface CaseService {
  open(req: OpenCaseRequest, caller: Caller): Promise<OpenCaseResponse>;
  poll(
    caseId: string,
    q: { sessionId: string; nonce: string; waitSeconds: number },
    abort: AbortSignal,
  ): Promise<AnswerPollResponse | 'unknown'>;
  decide(caseId: string, input: { decision: Decision; holdMs: number | null }): Promise<CaseView>;
  sendAgain(caseId: string, holdMs: number | null): Promise<CaseView>;
  signal(s: CaseSignal): void;
  openDerived(r: DerivedCaseRequest): Promise<CaseView | null>;
  closeDerived(sessionId: string, kind: CaseKind, reason: string): void;
  importParked(records: readonly ParkRecord[]): void;
  reopenAfterRestart(): void;
  onSessionResumed(sessionId: string): void;
  sweep(): void;
  count(): NeedsYouCount;
  inbox(): InboxView;
  get(caseId: string): CaseView | undefined;
  onChange(fn: (c: CaseView) => void): () => void;
}

const OPEN_ROUTE = 'POST /v1/cases';
const EDIT_TOOLS: readonly string[] = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const DESCRIPTION_MAX = 1000;
const QUESTIONS_MAX = 10;
/** The card text of a danger case whose full command was lost to a restart (spec 3.5). */
export const HIDDEN_AFTER_RESTART =
  'The full command is kept only in memory, so details are hidden after a restart.';

interface Asker {
  via: AskerVia;
  toolUseId: string | null;
  deadlineAt: string;
}

/** What a case keeps in memory only. */
interface CaseMemory {
  /** The full display text (command, edit target); never logged. */
  text: string | null;
  input: unknown;
  /** The decision with its free text (the deny note); the log keeps only its hash. */
  decision: Decision | null;
  askers: Map<string, Asker>;
}

/** The parts of a request an answer is bound to. */
interface Bound {
  askerNonce: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(input: unknown, key: string): string | null {
  const value = isRecord(input) ? input[key] : undefined;
  return typeof value === 'string' ? value : null;
}

/** The command text of a shell call, or null for another tool. */
function shellCommand(tool: string, input: unknown): string | null {
  return SHELL_TOOLS.includes(tool) ? stringField(input, 'command') : null;
}

/** What the card shows as the call: the command, the edit target, or the input as JSON. */
function displayText(tool: string, input: unknown): string | null {
  if (SHELL_TOOLS.includes(tool)) return stringField(input, 'command');
  if (EDIT_TOOLS.includes(tool)) {
    return stringField(input, 'file_path') ?? stringField(input, 'notebook_path');
  }
  if (tool === 'AskUserQuestion') return null;
  try {
    return capText(canonicalJson(input), 4096);
  } catch {
    return null;
  }
}

function titleOf(kind: CaseKind, tool: string, questions: Question[] | null): string {
  if (kind === 'danger') {
    return SHELL_TOOLS.includes(tool) ? 'Dangerous command' : 'Protected file change';
  }
  if (kind === 'question') return redact(questions?.[0]?.header ?? 'Question');
  return `${tool} needs permission`;
}

/** The questions of an `AskUserQuestion` input (K7 shape), redacted, or null. */
function questionsOf(input: unknown): Question[] | null {
  const list = isRecord(input) ? input['questions'] : undefined;
  if (!Array.isArray(list) || list.length === 0) return null;
  const out: Question[] = [];
  for (const q of list.slice(0, QUESTIONS_MAX)) {
    if (!isRecord(q) || typeof q['question'] !== 'string' || !Array.isArray(q['options'])) {
      return null;
    }
    const options = q['options'].flatMap((o) =>
      isRecord(o) && typeof o['label'] === 'string'
        ? [
            {
              label: redact(o['label']),
              description: redact(typeof o['description'] === 'string' ? o['description'] : ''),
            },
          ]
        : [],
    );
    out.push({
      question: redact(q['question']),
      header: redact(typeof q['header'] === 'string' ? q['header'] : ''),
      options,
      multiSelect: q['multiSelect'] === true,
    });
  }
  return out;
}

/** Spec 2.6: the first `addRules` suggestion, else the exact rule; none in auto mode. */
function suggestedRuleOf(req: OpenCaseRequest, session: SessionRow): string | null {
  if (req.kind !== 'permission' || session.mode === 'auto') return null;
  const suggested = ruleOfSuggestion(req.permissionSuggestions);
  if (suggested !== null) return suggested;
  const command = shellCommand(req.tool, req.input);
  return command === null ? null : `${req.tool}(${command})`;
}

/** The decision as the log keeps it: no free text, a deny note as its SHA-256 only. */
function decisionPayload(decision: Decision): CaseDecidedPayload['decision'] {
  switch (decision.kind) {
    case 'deny':
      return {
        kind: 'deny',
        stop: decision.stop,
        ...(decision.note === null ? {} : { noteSha256: sha256Hex(decision.note) }),
      };
    case 'allow-always':
      return { kind: 'allow-always' };
    case 'answer':
      return { kind: 'answer', answerCount: Object.keys(decision.answers).length };
    default:
      return { kind: decision.kind };
  }
}

/** The decision of a case whose memory a restart dropped; a deny note is lost. */
function decisionOfRow(row: CaseRow): Decision | null {
  if (row.decision?.kind === 'allow') return { kind: 'allow' };
  if (row.decision?.kind === 'deny') {
    return { kind: 'deny', note: null, stop: row.decision.stop ?? false };
  }
  return null;
}

function notImplemented(task: '5b' | '5c'): never {
  throw new Error(`not implemented: Task ${task}`);
}

export function createCaseService(deps: CaseServiceDeps): CaseService {
  const { store } = deps;
  const db = store.db;
  const releases = createReleases({ store, clock: deps.clock });
  const memory = new Map<string, CaseMemory>();
  const listeners = new Set<(c: CaseView) => void>();
  const waiters = new Map<string, Set<() => void>>();

  const nowIso = (): string => deps.clock().toISOString();

  function append<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    where: { sessionId: string; projectId: string | null },
    id: string = randomUUID(),
  ): void {
    store.append({
      id,
      type,
      at: nowIso(),
      sessionId: where.sessionId,
      ...(where.projectId === null ? {} : { projectId: where.projectId }),
      payload,
    });
  }

  function memoryOf(caseId: string): CaseMemory {
    let mem = memory.get(caseId);
    if (!mem) {
      mem = { text: null, input: undefined, decision: null, askers: new Map() };
      memory.set(caseId, mem);
    }
    return mem;
  }

  function sign(caseId: string, bound: Bound, answer: HookAnswer): SignedAnswer {
    return deps.keys.sign({
      v: 1,
      caseId,
      askerNonce: bound.askerNonce,
      sessionId: bound.sessionId,
      inputHash: bound.inputHash,
      cwd: bound.cwd,
      expiresAt: new Date(deps.clock().getTime() + SIGNATURE_TTL_S * 1000).toISOString(),
      outcome: answer.outcome,
      hookOutput: answer.hookOutput,
    });
  }

  function view(row: CaseRow): CaseView {
    const mem = memory.get(row.id);
    const session = getSession(db, row.sessionId);
    const projectId = row.projectId ?? session?.projectId ?? '';
    const project = listProjects(db).find((p) => p.id === projectId);
    const fullText = mem?.text ?? null;
    const shown = fullText ?? row.text;
    const release = releases.latestOfCase(row.id);
    const releaseExpired =
      release?.state === 'created' &&
      release.expiresAt !== null &&
      Date.parse(release.expiresAt) <= deps.clock().getTime();
    const deadlines = [...(mem?.askers.values() ?? [])].map((a) => a.deadlineAt).sort();
    let blastRadius: CaseView['blastRadius'] = null;
    if (row.kind === 'danger') {
      if (fullText === null) {
        blastRadius = {
          status: 'unavailable',
          summary: null,
          atLeast: false,
          reason: HIDDEN_AFTER_RESTART,
        };
      } else {
        const summary = deps.blastSummary?.(row.id) ?? null;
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
      outsideWorktree: row.facts.outsideWorktree,
      hiddenCharCount: row.facts.hiddenCharCount,
      identicalCount: row.identicalCount,
      retryCount: row.retryCount,
      openedAt: row.openedAt,
      waitUntil: row.state === 'open' ? (deadlines.at(-1) ?? row.facts.waitUntil) : null,
      answerInTerminal: false,
      terminalOnly: false,
      counted: row.counted,
      release: release
        ? { state: releaseExpired ? 'expired' : release.state, expiresAt: release.expiresAt }
        : null,
      deliveryState: row.deliveredAt === null ? 'none' : 'delivered',
      blastRadius,
      questions: row.facts.questions,
      lastAssistantMessage: null,
      suggestedRule: row.facts.suggestedRule,
      alwaysAllowRefusal: null,
      stall: null,
      pauseLimits: null,
      closedText: null,
      closedAt:
        row.state === 'decided'
          ? row.decidedAt
          : row.state === 'closed-elsewhere'
            ? row.updatedAt
            : null,
      shellFlags: row.facts.shellFlags,
    };
  }

  function get(caseId: string): CaseView | undefined {
    const row = getCase(db, caseId);
    return row ? view(row) : undefined;
  }

  /** After a commit: publish the view, tell listeners and wake the polls of this case. */
  function changed(caseIds: readonly string[]): void {
    for (const caseId of new Set(caseIds)) {
      const v = get(caseId);
      if (v) {
        deps.publish({ v: 1, kind: 'case', case: v });
        for (const fn of listeners) {
          try {
            fn(v);
          } catch {
            // A failing listener must not stop the others or the asker's answer.
          }
        }
      }
      for (const wake of waiters.get(caseId) ?? []) wake();
    }
  }

  function refuse(caller: Caller, reason: string, status = 422): never {
    deps.audit({
      route: OPEN_ROUTE,
      presented: caller.capability,
      sessionId: caller.sessionId,
      reason,
    });
    throw new HttpError(status, reason);
  }

  function keyOf(req: OpenCaseRequest): string {
    return caseKeyString({
      sessionId: req.sessionId,
      kind: req.kind,
      toolUseId: req.toolUseId,
      inputHash: req.inputHash,
      cwd: req.cwd,
      askerNonce: req.askerNonce,
    });
  }

  /**
   * True while a denied call is still denied at once: no `UserPromptSubmit` since the decision
   * whose prompt Orchtopus did not type itself (spec 2.2).
   */
  function denyWindowOpen(row: CaseRow): boolean {
    const decidedAt = row.decidedAt;
    if (decidedAt === null) return false;
    const last = lastPromptAt(db, row.sessionId);
    if (last === null || last <= decidedAt) return true;
    const prompts = db
      .prepare<[string, string], { payload: string }>(
        `SELECT payload FROM events WHERE session_id = ? AND type = 'hook.received' AND at > ?
           ORDER BY seq`,
      )
      .all(row.sessionId, decidedAt);
    for (const { payload } of prompts) {
      const p = JSON.parse(payload) as { hookEventName?: unknown; data?: unknown };
      if (p.hookEventName !== 'UserPromptSubmit') continue;
      const fields = isRecord(p.data) ? p.data['fields'] : undefined;
      const sha = isRecord(fields) ? fields['prompt_sha256'] : undefined;
      if (typeof sha !== 'string' || !deps.pty.isOwnPrompt(row.sessionId, sha)) return false;
    }
    return true;
  }

  /** Spec 2.2 steps 1 to 3 for a danger asker; null when the call goes on to step 4. */
  function checkOrder(
    req: OpenCaseRequest,
    verdict: Verdict | null,
    touched: string[],
  ): OpenCaseResponse | null {
    // Step 1: a hard block (the asker checks it locally first; this is the app's second line).
    if (verdict?.kind === 'hard-block') {
      return {
        status: 'answered',
        caseId: `hard-block:${verdict.ruleId}`,
        signed: sign(`hard-block:${verdict.ruleId}`, req, {
          outcome: 'deny',
          hookOutput: preToolDeny(verdict.reason),
        }),
      };
    }
    // Step 2: a release for (session, hash, cwd), unused or used by this tool_use_id. A call
    // without a tool_use_id cannot claim one, so it never passes on a release.
    if (req.toolUseId !== null) {
      const release = releases.find(req);
      if (release) {
        releases.claim(release, req.toolUseId, req.via);
        touched.push(release.caseId);
        return {
          status: 'answered',
          caseId: release.caseId,
          signed: sign(release.caseId, req, answerOutput('danger', req.input, { kind: 'allow' })),
        };
      }
    }
    // Step 3: a retry of a parked command or of a denied call (another key, same call).
    const key = keyOf(req);
    const earlier = listCases(db, {
      sessionId: req.sessionId,
      kinds: ['danger'],
      states: ['parked', 'decided'],
    })
      .filter((c) => c.inputHash === req.inputHash && c.cwd === req.cwd && c.key !== key)
      .reverse();
    for (const c of earlier) {
      const where = { sessionId: c.sessionId, projectId: c.projectId };
      if (c.state === 'parked') {
        assertTransition('parked', 'parked', { kind: 'danger', origin: 'hook' });
        append('case.joined', { caseId: c.id, reason: 'retry-parked', via: req.via }, where);
        touched.push(c.id);
        return { status: 'answered', caseId: c.id, signed: sign(c.id, req, parkOutput()) };
      }
      if (c.decision?.kind === 'deny' && denyWindowOpen(c)) {
        assertTransition('decided', 'decided', { kind: 'danger', origin: 'hook' });
        append('case.joined', { caseId: c.id, reason: 'retry-denied', via: req.via }, where);
        touched.push(c.id);
        const decision = memory.get(c.id)?.decision ?? decisionOfRow(c);
        const answer =
          decision === null ? parkOutput() : answerOutput('danger', req.input, decision);
        return { status: 'answered', caseId: c.id, signed: sign(c.id, req, answer) };
      }
    }
    return null;
  }

  function waitUntilOf(deadlineAt: string): string {
    const now = deps.clock().getTime();
    const deadline = isIsoTime(deadlineAt) ? Date.parse(deadlineAt) : Number.NaN;
    if (Number.isNaN(deadline) || deadline <= now || deadline > now + HOOK_TIMEOUT_S * 1000) {
      return new Date(now + HOLD_DEADLINE_S * 1000).toISOString();
    }
    return deadlineAt;
  }

  /** Step 4: open the case or join the one with this key. Runs inside a transaction. */
  function openOrJoin(
    req: OpenCaseRequest,
    session: SessionRow,
    verdict: Verdict | null,
    touched: string[],
  ): OpenCaseResponse {
    const key = keyOf(req);
    const text = displayText(req.tool, req.input);
    const asker: Asker = {
      via: req.via,
      toolUseId: req.toolUseId,
      deadlineAt: waitUntilOf(req.deadlineAt),
    };
    const existing = findCaseByKey(db, key);
    if (existing) {
      const mem = memoryOf(existing.id);
      // The hash was checked against the stored one, so the full text may come back (spec 2.2).
      if (mem.text === null) mem.text = text;
      if (mem.input === undefined) mem.input = req.input;
      const isNew = !mem.askers.has(req.askerNonce);
      mem.askers.set(req.askerNonce, asker);
      const where = { sessionId: existing.sessionId, projectId: existing.projectId };
      const inDeadline = Date.parse(asker.deadlineAt) > deps.clock().getTime();
      if (existing.state === 'parked' && existing.kind === 'danger' && inDeadline) {
        assertTransition('parked', 'open', { kind: 'danger', origin: 'hook' });
        append('case.reopened', { caseId: existing.id, via: req.via }, where);
      } else if (isNew) {
        append('case.joined', { caseId: existing.id, reason: 'asker', via: req.via }, where);
      }
      touched.push(existing.id);
      const state = getCase(db, existing.id)?.state ?? existing.state;
      return { status: 'open', caseId: existing.id, state, joined: true };
    }
    const caseId = randomUUID();
    const questions = req.kind === 'question' ? questionsOf(req.input) : null;
    const description = stringField(req.input, 'description') ?? req.description;
    const facts: CaseFacts = {
      title: titleOf(req.kind, req.tool, questions),
      description: description === null ? null : capText(redact(description), DESCRIPTION_MAX),
      ruleIds: verdict?.kind === 'hold' ? verdict.ruleIds : [],
      category: null,
      outsideWorktree: false,
      hiddenCharCount: text === null ? 0 : showHidden(text).count,
      questions,
      suggestedRule: ((rule) => (rule === null ? null : redact(rule)))(
        suggestedRuleOf(req, session),
      ),
      shellFlags: shellFlags(req.tool, req.input),
      waitUntil: asker.deadlineAt,
    };
    const payload: CaseOpenedPayload = {
      caseId,
      sessionId: req.sessionId,
      projectId: session.projectId,
      kind: req.kind,
      key,
      toolName: req.tool,
      toolUseId: req.toolUseId,
      inputHash: req.inputHash,
      cwd: req.cwd,
      redactedText: text === null ? null : capParkCommand(redact(text)),
      facts,
      counted: true,
      state: 'open',
      origin: req.via === 'guard' ? 'guard' : 'hook',
    };
    append('case.opened', payload, { sessionId: req.sessionId, projectId: session.projectId });
    memory.set(caseId, {
      text,
      input: req.input,
      decision: null,
      askers: new Map([[req.askerNonce, asker]]),
    });
    touched.push(caseId);
    return { status: 'open', caseId, state: 'open', joined: false };
  }

  async function open(req: OpenCaseRequest, caller: Caller): Promise<OpenCaseResponse> {
    // Every hook handler scopes to the caller's own session (spec 1.2): `authorize` checks only
    // the capability.
    if (caller.capability !== 'hook' || caller.sessionId !== req.sessionId) {
      refuse(caller, 'A hook token can open cases of its own session only', 403);
    }
    const session = getSession(db, req.sessionId);
    if (!session) throw new HttpError(404, 'Unknown session');
    // The app hashes the input itself and never trusts the stated hash (spec 1.2).
    let inputHash: string;
    try {
      inputHash = hashToolInput(req.tool, req.input);
    } catch {
      refuse(caller, 'The tool input has no command text to bind');
    }
    if (inputHash !== req.inputHash) refuse(caller, 'The input hash does not match the tool input');
    if (req.commandFull !== null && req.commandFull !== shellCommand(req.tool, req.input)) {
      refuse(caller, 'The command text does not match the tool input');
    }
    const known = findCaseByKey(db, keyOf(req));
    if (known && (known.inputHash !== inputHash || known.cwd !== req.cwd)) {
      refuse(caller, 'The request does not match the stored tool input hash');
    }
    let verdict: Verdict | null = null;
    if (!req.lookupOnly) {
      try {
        verdict = await deps.classify({
          tool: req.tool,
          input: req.input,
          cwd: req.cwd,
          worktree: session.worktreePath,
          projectId: session.projectId,
        });
      } catch {
        // No verdict: a danger call still gets its card; nothing is allowed without the user.
        verdict = null;
      }
    }
    const touched: string[] = [];
    const response = store.transaction((): OpenCaseResponse => {
      if (req.kind === 'danger') {
        const early = checkOrder(req, verdict, touched);
        if (early) return early;
      }
      if (req.lookupOnly) return { status: 'none' };
      return openOrJoin(req, session, verdict, touched);
    });
    changed(touched);
    return response;
  }

  function importParked(records: readonly ParkRecord[]): void {
    const touched: string[] = [];
    store.transaction(() => {
      for (const r of records) {
        const session = getSession(db, r.sessionId);
        // A record of a removed session has no card to go on.
        if (!session) continue;
        const caseId = `parked-${r.id}`;
        const key = caseKeyString({
          sessionId: r.sessionId,
          kind: 'danger',
          toolUseId: r.toolUseId,
          inputHash: r.inputHash,
          cwd: r.cwd,
          askerNonce: `park:${r.id}`,
        });
        if (getCase(db, caseId) || findCaseByKey(db, key)) continue;
        const text = capParkCommand(redact(r.commandRedacted));
        const payload: CaseOpenedPayload = {
          caseId,
          sessionId: r.sessionId,
          projectId: session.projectId,
          kind: 'danger',
          key,
          toolName: r.tool,
          toolUseId: r.toolUseId,
          inputHash: r.inputHash,
          cwd: r.cwd,
          redactedText: text,
          facts: {
            title: titleOf('danger', r.tool, null),
            description: null,
            ruleIds: [...r.ruleIds],
            category: null,
            outsideWorktree: false,
            hiddenCharCount: showHidden(text).count,
            questions: null,
            suggestedRule: null,
            // The record does not carry the flags (spec 3.5 stored form).
            shellFlags: null,
            waitUntil: null,
          },
          counted: true,
          state: 'parked',
          origin: 'spool',
        };
        append(
          'case.opened',
          payload,
          { sessionId: r.sessionId, projectId: session.projectId },
          `case.opened:${caseId}`,
        );
        touched.push(caseId);
      }
    });
    changed(touched);
  }

  async function decide(
    caseId: string,
    input: { decision: Decision; holdMs: number | null },
  ): Promise<CaseView> {
    const { decision, holdMs } = input;
    if (decision.kind === 'allow-always') notImplemented('5c');
    if (decision.kind !== 'allow' && decision.kind !== 'deny') notImplemented('5b');
    const changedNow = store.transaction((): boolean => {
      const row = getCase(db, caseId);
      if (!row) throw new HttpError(404, 'Unknown case');
      const dangerAllow = row.kind === 'danger' && decision.kind === 'allow';
      if (dangerAllow && (holdMs === null || holdMs < HOLD_MS)) {
        throw new HttpError(422, 'Hold the button to allow a dangerous command', 'holdMs');
      }
      if (row.state === 'decided') {
        // A new hold after an expired release is `decided → decided` (ruling C4); otherwise the
        // same decision again is a no-op and another one is refused.
        const release = releases.latestOfCase(caseId);
        const newHold =
          dangerAllow && row.decision?.kind === 'allow' && release?.state === 'expired';
        if (!newHold) {
          if (row.decision?.kind === decision.kind) return false;
          throw new HttpError(409, 'This case is already decided');
        }
      }
      assertTransition(row.state, 'decided', { kind: row.kind, origin: 'app' });
      const where = { sessionId: row.sessionId, projectId: row.projectId };
      append('case.decided', { caseId, decision: decisionPayload(decision), holdMs }, where);
      if (dangerAllow) {
        // While the asker waits the clock starts now; a parked case's clock starts at the
        // confirmed PTY delivery (spec 1.4, 1.5; Task 5b).
        const askerWaits = row.state === 'open';
        releases.create(
          {
            caseId,
            sessionId: row.sessionId,
            projectId: row.projectId,
            inputHash: row.inputHash,
            cwd: row.cwd,
          },
          askerWaits ? releases.expiryFrom(deps.clock()) : null,
        );
      }
      memoryOf(caseId).decision = decision;
      return true;
    });
    if (changedNow) changed([caseId]);
    const v = get(caseId);
    if (!v) throw new HttpError(404, 'Unknown case');
    return Promise.resolve(v);
  }

  /** The poll answer now; claims the release of a danger allow for the asker's call. */
  function answerNow(
    caseId: string,
    q: { sessionId: string; nonce: string },
    touched: string[],
  ): AnswerPollResponse | 'unknown' {
    const row = getCase(db, caseId);
    if (!row || row.sessionId !== q.sessionId) return 'unknown';
    const asker = memory.get(caseId)?.askers.get(q.nonce);
    if (!asker) return 'unknown';
    if (row.state === 'open') return { status: 'pending' };
    if (row.state !== 'decided') return { status: 'closed' };
    const decision = memory.get(caseId)?.decision ?? decisionOfRow(row);
    if (decision === null) return { status: 'closed' };
    if (row.kind === 'danger' && decision.kind === 'allow') {
      // Only a release passes a held call: bound to this call's tool_use_id (spec 1.4).
      if (asker.toolUseId === null) return { status: 'closed' };
      const release = releases.find({ ...row, toolUseId: asker.toolUseId });
      if (!release || release.caseId !== caseId) return { status: 'closed' };
      releases.claim(release, asker.toolUseId, asker.via);
      touched.push(caseId);
    }
    const bound = {
      askerNonce: q.nonce,
      sessionId: row.sessionId,
      inputHash: row.inputHash,
      cwd: row.cwd,
    };
    const input = memory.get(caseId)?.input;
    return {
      status: 'answered',
      signed: sign(caseId, bound, answerOutput(row.kind, input, decision)),
    };
  }

  function waitForChange(caseId: string, ms: number, abort: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let set = waiters.get(caseId);
      if (!set) {
        set = new Set();
        waiters.set(caseId, set);
      }
      const own = set;
      const done = (): void => {
        clearTimeout(timer);
        abort.removeEventListener('abort', done);
        own.delete(done);
        if (own.size === 0 && waiters.get(caseId) === own) waiters.delete(caseId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      abort.addEventListener('abort', done, { once: true });
      own.add(done);
    });
  }

  async function poll(
    caseId: string,
    q: { sessionId: string; nonce: string; waitSeconds: number },
    abort: AbortSignal,
  ): Promise<AnswerPollResponse | 'unknown'> {
    const waitMs = Math.min(Math.max(q.waitSeconds, 0), POLL_S) * 1000;
    const until = Date.now() + waitMs;
    for (;;) {
      const touched: string[] = [];
      const answer = store.transaction(() => answerNow(caseId, q, touched));
      changed(touched);
      if (answer === 'unknown' || answer.status !== 'pending') return answer;
      const left = until - Date.now();
      if (left <= 0 || abort.aborted) return answer;
      await waitForChange(caseId, left, abort);
    }
  }

  return {
    open,
    poll,
    decide,
    sendAgain: () => notImplemented('5b'),
    signal: () => notImplemented('5b'),
    openDerived: () => notImplemented('5c'),
    closeDerived: () => notImplemented('5c'),
    importParked,
    reopenAfterRestart: () => {
      // Task 5a part: every unused release expires with the app restart (spec 1.4, 2.2). Task 5b
      // adds the REJOIN_S timer for open danger cases and the dropped PTY deliveries.
      changed(store.transaction(() => releases.expireAll({}, 'restart')));
    },
    onSessionResumed: (sessionId) => {
      changed(store.transaction(() => releases.expireAll({ sessionId }, 'session-resume')));
    },
    sweep: () => notImplemented('5b'),
    count: () => notImplemented('5c'),
    inbox: () => notImplemented('5c'),
    get,
    onChange: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
