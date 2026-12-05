// Test helpers for the case service: a temp store, a fake clock, in-memory keys and stub deps.
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { OpenCaseRequest, StreamMessage } from '../../shared/api-types';
import type { Verdict } from '../../shared/cases';
import {
  generateDecisionKeys,
  signAnswer,
  signHello,
  signVerdict,
  verifyAnswer,
} from '../../shared/decision-signing';
import type { AuditEntry } from '../../shared/events';
import { hashToolInput } from '../../shared/hash';
import type { SignedAnswer, VerifyResult, AnswerBody } from '../../shared/signed-types';
import { HOLD_DEADLINE_S } from '../timings';
import { appendAudit } from '../api/audit';
import { openStore, readEvents, type StoredEvent, type Store } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { createCaseService } from './case-service';
import type { DecisionKeys } from './decision-keys';
import type { CaseService, CaseServiceDeps, PtyDelivery, RuleStore } from './types';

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
  /** Prompt hashes the stub PTY delivery typed itself. */
  ownPrompts: Set<string>;
  pty: PtyDelivery;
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
  verify(signed: SignedAnswer, req: OpenCaseRequest, caseId?: string): VerifyResult<AnswerBody>;
  close(): void;
}

function notImplemented(name: string): () => never {
  return () => {
    throw new Error(`stub ${name} not used in this test`);
  };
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
  const pty: PtyDelivery = {
    enqueue: vi.fn(),
    tick: vi.fn(),
    onPromptSubmitted: () => null,
    isOwnPrompt: (_sessionId, sha) => ownPrompts.has(sha),
  };
  const rules: RuleStore = {
    add: notImplemented('rules.add'),
    remove: notImplemented('rules.remove'),
    listForProject: () => [],
    refusal: () => Promise.resolve(null),
  };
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
  const service = createCaseService(deps);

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

  return {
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
    audits,
    published,
    events: (type) =>
      readEvents(store.db).filter((event) => type === undefined || event.type === type),
    addSession,
    promptSubmitted: (sessionId, promptSha256) => {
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
    },
    danger: (o = {}) => build('danger', o),
    permission: (o = {}) => build('permission', o),
    verify: (signed, req, caseId) =>
      verifyAnswer(keys.publicKeyPem, signed, {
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
}
