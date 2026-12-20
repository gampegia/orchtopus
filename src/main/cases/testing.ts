// Test helpers for the case service: a temp store, a fake clock, in-memory keys and stub deps.
import { randomUUID } from 'node:crypto';
import type { OpenCaseRequest, StreamMessage } from '../../shared/api-types';
import type { CaseKind, Verdict } from '../../shared/cases';
import {
  generateDecisionKeys,
  signAnswer,
  signHello,
  signVerdict,
  verifyAnswer,
} from '../../shared/decision-signing';
import type { AuditEntry, CaseOpenedPayload } from '../../shared/events';
import { hashToolInput } from '../../shared/hash';
import type { SignedAnswer, VerifyResult, AnswerBody } from '../../shared/signed-types';
import { sha256Hex } from '../../shared/hash';
import type { ObservedTriple } from '../sessions/state-rules';
import { HOLD_DEADLINE_S } from '../timings';
import { appendAudit } from '../api/audit';
import type { Keystroke } from '../api/routes/terminals';
import { openStore, readEvents, type StoredEvent, type Store } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { createCaseService } from './case-service';
import { createPtyDelivery } from './pty-delivery';
import { hasLivePrompt } from './case-service-helpers';
import { createRuleStore } from './rules';
import type { DecisionKeys } from './decision-keys';
import type { CaseService, CaseServiceDeps, PtyDelivery, RuleStore, StoredFacts } from './types';

export const SESSION = 'upload-fix';
export const OTHER_SESSION = 'report-export';
export const PROJECT = 'acme-app';
export const WORKTREE = 'C:\\work\\acme-app\\.claude\\worktrees\\upload-fix';
export const OTHER_WORKTREE = 'C:\\work\\acme-app\\.claude\\worktrees\\report-export';
export const START = Date.UTC(2026, 11, 1, 9, 0, 0);

/** Keys that live in memory only; same contract as createDecisionKeys. */
export function memoryKeys(): DecisionKeys {
  const { privateKey, publicKeyPem } = generateDecisionKeys();
  return {
    publicKeyPem,
    sign: (body) => signAnswer(privateKey, body),
    signVerdict: (body) => signVerdict(privateKey, body),
    signHello: (h) => signHello(privateKey, h),
  };
}

/** A nonce built at runtime, so no token-shaped literal sits in the source. */
export function nonce(): string {
  return randomUUID().replaceAll('-', '');
}

export interface DerivedCase {
  caseId: string;
  toolUseId: string;
  inputHash: string;
}

export interface CaseHarness {
  temp: TempDir;
  store: Store;
  keys: DecisionKeys;
  service: CaseService;
  deps: CaseServiceDeps;
  now: () => Date;
  /** Moves the fake clock on. */
  advance(seconds: number): void;
  /** What `classify` answers next (default: hold with `force-push`). */
  setVerdict(verdict: Verdict): void;
  /** Prompt hashes that count as typed by Orchtopus besides what the PTY delivery typed. */
  ownPrompts: Set<string>;
  /** A real PTY delivery on the fake clock; it types only once a test calls `observe`. */
  pty: PtyDelivery;
  /** What the PTY delivery typed: [session id, text without the Enter]. */
  writes: [string, string][];
  /** Sets what `agents --json` shows for a session (default 'unknown': nothing is typed). */
  observe(sessionId: string, observed: ObservedTriple | 'missing' | 'unknown'): void;
  /** A keystroke into the session's attached terminal, now. */
  keystroke(sessionId: string, kind: Keystroke['kind']): void;
  /**
   * Plays the `UserPromptSubmit` of the last turn typed into the session: logs the hook event
   * and calls `confirmDelivery`. Returns the confirmed case id.
   */
  submitTyped(sessionId: string): string | null;
  /**
   * A new app run on the same log: new keys, new PTY delivery and memory, then
   * `reopenAfterRestart`. Returns the keys of the run before.
   */
  restart(): DecisionKeys;
  audits: AuditEntry[];
  published: StreamMessage[];
  events(type?: string): StoredEvent[];
  addSession(id: string, worktree: string, mode?: 'auto' | 'manual'): void;
  /** Appends a `UserPromptSubmit` hook event with this prompt hash at the current time. */
  promptSubmitted(sessionId: string, promptSha256: string): void;
  /** A danger open request for a Bash command, hashed right. */
  danger(over?: Partial<OpenCaseRequest> & { command?: string }): OpenCaseRequest;
  /** A permission open request (no tool_use_id, as `PermissionRequest` sends it). */
  permission(over?: Partial<OpenCaseRequest> & { command?: string }): OpenCaseRequest;
  /**
   * A derived case of the session, logged directly (Task 5c opens these). A null command logs
   * the shape a block without its tool input has: no text, the hash of nothing.
   */
  derived(kind: CaseKind, command?: string | null, facts?: Partial<StoredFacts>): DerivedCase;
  verify(signed: SignedAnswer, req: OpenCaseRequest, caseId?: string): VerifyResult<AnswerBody>;
  close(): void;
}

export function makeCaseHarness(over: Partial<CaseServiceDeps> = {}): CaseHarness {
  const temp = makeTempDir();
  const store = openStore(temp.file('state.db'));
  let ms = START;
  const now = (): Date => new Date(ms);
  const iso = (): string => now().toISOString();
  let verdict: Verdict = { kind: 'hold', ruleIds: ['force-push'] };
  const ownPrompts = new Set<string>();
  const audits: AuditEntry[] = [];
  const published: StreamMessage[] = [];
  const keys = memoryKeys();
  const writeAudit = appendAudit(store, iso);
  const observed = new Map<string, ObservedTriple | 'missing' | 'unknown'>();
  const keystrokes = new Map<string, Keystroke>();
  const writes: [string, string][] = [];
  const makePty = (): PtyDelivery => {
    const real = createPtyDelivery({
      now: () => ms,
      observed: (id) => observed.get(id) ?? 'unknown',
      lastKeystroke: (id) => keystrokes.get(id) ?? null,
      // The harness polls without pause: every observation is fresh.
      observedAt: () => ms,
      livePrompt: (id) => hasLivePrompt(store.db, id),
      write: (sessionId, text) => {
        writes.push([sessionId, text.replace(/\r$/, '')]);
        return Promise.resolve();
      },
    });
    return {
      ...real,
      isOwnPrompt: (sessionId, sha) => ownPrompts.has(sha) || real.isOwnPrompt(sessionId, sha),
    };
  };
  const pty = makePty();
  const rules: RuleStore = createRuleStore({
    store,
    clock: now,
    checkRule: () => Promise.resolve(null),
  });
  const deps: CaseServiceDeps = {
    store,
    keys,
    clock: now,
    classify: () => Promise.resolve(verdict),
    pty,
    rules,
    ready: () => true,
    publish: (m) => published.push(m),
    audit: (entry) => {
      audits.push(entry);
      writeAudit(entry);
    },
    ...over,
  };
  let service = createCaseService(deps);

  const addSession = (id: string, worktree: string, mode: 'auto' | 'manual' = 'manual'): void => {
    store.append({
      id: randomUUID(),
      type: 'session.created',
      at: iso(),
      projectId: PROJECT,
      sessionId: id,
      payload: { task: id, branch: id, worktreePath: worktree, mode, model: null, effort: null },
    });
  };
  store.append({
    id: randomUUID(),
    type: 'project.added',
    at: iso(),
    projectId: PROJECT,
    payload: { name: 'acme-app', path: 'C:\\work\\acme-app', config: {} },
  });
  addSession(SESSION, WORKTREE);
  addSession(OTHER_SESSION, OTHER_WORKTREE);

  const build = (
    kind: OpenCaseRequest['kind'],
    over: Partial<OpenCaseRequest> & { command?: string },
  ): OpenCaseRequest => {
    const { command = 'git push --force origin main', ...rest } = over;
    const tool = rest.tool ?? 'Bash';
    const input = rest.input ?? { command, description: 'Push the branch' };
    let inputHash: string;
    try {
      inputHash = hashToolInput(tool, input);
    } catch {
      inputHash = '0'.repeat(64);
    }
    return {
      v: 1,
      kind,
      sessionId: SESSION,
      via: 'helper',
      toolUseId: kind === 'danger' ? `toolu_${nonce()}` : null,
      tool,
      input,
      inputHash,
      cwd: WORKTREE,
      askerNonce: nonce(),
      commandFull: tool === 'Bash' && rest.input === undefined ? command : null,
      commandRedacted: null,
      description: null,
      ruleIds: [],
      permissionSuggestions: [],
      questions: null,
      deadlineAt: new Date(ms + HOLD_DEADLINE_S * 1000).toISOString(),
      lookupOnly: false,
      ...rest,
    };
  };

  const promptSubmitted = (sessionId: string, promptSha256: string): void => {
    store.append({
      id: randomUUID(),
      type: 'hook.received',
      at: iso(),
      projectId: PROJECT,
      sessionId,
      payload: {
        hookEventName: 'UserPromptSubmit',
        data: { claudeSessionId: null, fields: { prompt_sha256: promptSha256 } },
      },
    });
  };

  const self: CaseHarness = {
    temp,
    store,
    keys,
    service,
    deps,
    now,
    advance: (seconds) => {
      ms += seconds * 1000;
    },
    setVerdict: (v) => {
      verdict = v;
    },
    ownPrompts,
    pty,
    writes,
    keystroke: (sessionId, kind) => {
      keystrokes.set(sessionId, { at: ms, kind });
    },
    observe: (sessionId, value) => {
      observed.set(sessionId, value);
    },
    submitTyped: (sessionId) => {
      const last = writes.filter(([id]) => id === sessionId).at(-1);
      if (!last) throw new Error(`nothing was typed into ${sessionId}`);
      const sha = sha256Hex(last[1]);
      promptSubmitted(sessionId, sha);
      return self.service.confirmDelivery(sessionId, sha);
    },
    restart: () => {
      const before = self.keys;
      self.keys = memoryKeys();
      self.pty = makePty();
      self.deps = { ...self.deps, keys: self.keys, pty: self.pty };
      service = createCaseService(self.deps);
      self.service = service;
      service.reopenAfterRestart();
      return before;
    },
    audits,
    published,
    events: (type) =>
      readEvents(store.db).filter((event) => type === undefined || event.type === type),
    addSession,
    promptSubmitted,
    danger: (o = {}) => build('danger', o),
    permission: (o = {}) => build('permission', o),
    derived: (kind, command = 'rm -rf build', extraFacts = {}) => {
      const caseId = randomUUID();
      const toolUseId = `toolu_${nonce()}`;
      const inputHash = command === null ? sha256Hex('') : hashToolInput('Bash', { command });
      const payload: CaseOpenedPayload = {
        caseId,
        sessionId: SESSION,
        projectId: PROJECT,
        kind,
        key: JSON.stringify([SESSION, kind, toolUseId]),
        toolName: 'Bash',
        toolUseId,
        inputHash,
        cwd: WORKTREE,
        redactedText: command,
        facts: {
          title: 'Blocked by auto mode',
          description: null,
          ruleIds: [],
          category: 'Irreversible local deletion',
          outsideWorktree: false,
          hiddenCharCount: 0,
          questions: null,
          suggestedRule: null,
          shellFlags: null,
          waitUntil: null,
          ...extraFacts,
        },
        counted: true,
        state: 'open',
        origin: 'derived',
      };
      store.append({
        id: randomUUID(),
        type: 'case.opened',
        at: iso(),
        sessionId: SESSION,
        projectId: PROJECT,
        payload,
      });
      return { caseId, toolUseId, inputHash };
    },
    verify: (signed, req, caseId) =>
      verifyAnswer(self.keys.publicKeyPem, signed, {
        ...(caseId === undefined ? {} : { caseId }),
        askerNonce: req.askerNonce,
        sessionId: req.sessionId,
        inputHash: req.inputHash,
        cwd: req.cwd,
        now: now(),
      }),
    close: () => {
      store.close();
      temp.remove();
    },
  };
  return self;
}
