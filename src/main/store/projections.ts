// Projection tables derived from the event log: projects, sessions, session_state, actions,
// and the M2 decision core: cases, releases and rules.
// applyEvent must stay deterministic (only the event decides the result), so a rebuild
// from the log gives exactly the rows that incremental apply produced.
import {
  canTransition,
  type CaseKind,
  type CaseState,
  type CloseSignal,
  type ReleaseState,
} from '../../shared/cases';
import type {
  ActionKind,
  CaseDecidedPayload,
  CaseFacts,
  CaseParkedPayload,
  EventPayloads,
  SessionType,
  StateWord,
} from '../../shared/events';
import { isClaudeSessionId } from '../../shared/hook-envelope';
import { RELEASE_CLAIM_GRACE_ON, RELEASE_CLAIM_GRACE_S, RELEASE_TTL_S } from '../timings';
import type { Db } from './db';
import { readEvents, type StoredEvent } from './event-rows';

/**
 * `session.state` with the session notice (spec 5.4: "The first prompt was not sent..."). The
 * shared payload has no `notice` field yet; null clears the notice, a missing field keeps it.
 */
export type SessionStateWithNotice = EventPayloads['session.state'] & { notice?: string | null };

export interface ProjectRow {
  id: string;
  name: string;
  path: string;
  config: unknown;
  addedAt: string;
}

export interface SessionRow {
  id: string;
  projectId: string;
  task: string;
  branch: string;
  worktreePath: string;
  type: SessionType;
  claudeSessionId: string | null;
  shortId: string | null;
  mode: string | null;
  model: string | null;
  effort: string | null;
  createdAt: string;
}

export interface SessionStateRow {
  sessionId: string;
  word: StateWord | null;
  reason: string | null;
  observed: unknown;
  lastActivityAt: string | null;
  lastStopAt: string | null;
  processStartedAt: string | null;
  starting: boolean;
  startFailed: string | null;
  contextPct: number | null;
  rateLimits: unknown;
  /** A plain text for the session header; cleared by the next `UserPromptSubmit`. */
  notice: string | null;
  updatedAt: string;
}

export interface CaseRow {
  id: string;
  key: string;
  sessionId: string;
  projectId: string | null;
  kind: CaseKind;
  state: CaseState;
  toolName: string | null;
  toolUseId: string | null;
  inputHash: string;
  cwd: string;
  /** The redacted text only. */
  text: string | null;
  facts: CaseFacts;
  counted: boolean;
  identicalCount: number;
  retryCount: number;
  decision: CaseDecidedPayload['decision'] | null;
  decidedAt: string | null;
  deliveredAt: string | null;
  closeSignal: CloseSignal | null;
  parkReason: CaseParkedPayload['reason'] | null;
  openedAt: string;
  updatedAt: string;
}

export interface ReleaseRow {
  id: string;
  caseId: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
  state: ReleaseState;
  usedBy: string | null;
  usedAt: string | null;
  createdAt: string;
  /** Null until the PTY delivery of a parked case is confirmed (spec 1.5). */
  expiresAt: string | null;
}

export interface RuleRow {
  id: string;
  projectId: string;
  ruleText: string;
  version: number;
  addedAt: string;
  removed: boolean;
}

export interface ActionStepRecord {
  name: string;
  result: unknown;
  at: string;
}

export type ActionStatus = 'pending' | 'done' | 'failed';

export interface ActionRecord {
  id: string;
  kind: ActionKind;
  status: ActionStatus;
  params: unknown;
  steps: ActionStepRecord[];
  attempts: number;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

const PROJECTION_TABLES = [
  'projects',
  'sessions',
  'session_state',
  'actions',
  'cases',
  'releases',
  'rules',
] as const;

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function parse(text: string | null): unknown {
  return text === null ? null : (JSON.parse(text) as unknown);
}

// An event without the id it needs changes no projection. It never throws: a throw here would
// abort the append, and during a rebuild it would stop the app from starting.
function applyProjectEvent(db: Db, event: StoredEvent): void {
  const projectId = event.projectId;
  if (projectId === undefined) return;
  switch (event.type) {
    case 'project.added': {
      const p = event.payload as EventPayloads['project.added'];
      db.prepare(
        `INSERT INTO projects (id, name, path, config, added_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, path = excluded.path,
           config = excluded.config, added_at = excluded.added_at`,
      ).run(projectId, p.name, p.path, json(p.config), event.at);
      return;
    }
    case 'project.updated': {
      const p = event.payload as EventPayloads['project.updated'];
      if (p.name !== undefined) {
        db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(p.name, projectId);
      }
      if (p.path !== undefined) {
        db.prepare('UPDATE projects SET path = ? WHERE id = ?').run(p.path, projectId);
      }
      if ('config' in p) {
        db.prepare('UPDATE projects SET config = ? WHERE id = ?').run(json(p.config), projectId);
      }
      return;
    }
    case 'project.removed':
      db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      return;
    default:
      return;
  }
}

/** True for hook data whose `source` is `startup` or `resume` (a new process). */
function isNewProcessSource(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) return false;
  const fields = (data as { fields?: unknown }).fields;
  if (typeof fields !== 'object' || fields === null) return false;
  const source = (fields as { source?: unknown }).source;
  return source === 'startup' || source === 'resume';
}

/**
 * The new Claude session id of a SessionStart from `/clear`; null for any other hook data, for
 * an id that is not a UUID (it would become the resume target) and for a spooled envelope (it
 * comes late and carries no token, so it never changes the id).
 */
function clearedSessionId(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const { claudeSessionId, fields, spooled } = data as {
    claudeSessionId?: unknown;
    fields?: unknown;
    spooled?: unknown;
  };
  if (spooled === true || typeof fields !== 'object' || fields === null) return null;
  if ((fields as { source?: unknown }).source !== 'clear') return null;
  return typeof claudeSessionId === 'string' && isClaudeSessionId(claudeSessionId)
    ? claudeSessionId
    : null;
}

function applySessionEvent(db: Db, event: StoredEvent): void {
  const sessionId = event.sessionId;
  if (sessionId === undefined) return;
  const touch = (): void => {
    db.prepare(
      `UPDATE session_state SET updated_at = ?
         WHERE session_id = ? AND (updated_at IS NULL OR updated_at <= ?)`,
    ).run(event.at, sessionId, event.at);
  };
  /** last_activity_at only moves forward, so late spool imports cannot rewind it. */
  const advanceActivity = (): void => {
    db.prepare(
      `UPDATE session_state SET last_activity_at = ?
         WHERE session_id = ? AND (last_activity_at IS NULL OR last_activity_at <= ?)`,
    ).run(event.at, sessionId, event.at);
  };
  switch (event.type) {
    case 'session.created': {
      const p = event.payload as EventPayloads['session.created'];
      const projectId = event.projectId;
      if (projectId === undefined) return;
      db.prepare(
        `INSERT OR IGNORE INTO sessions (id, project_id, task, branch, worktree_path, type, mode, model, effort, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sessionId,
        projectId,
        p.task,
        p.branch,
        p.worktreePath,
        p.type ?? 'feature',
        p.mode,
        p.model,
        p.effort,
        event.at,
      );
      db.prepare(
        'INSERT OR IGNORE INTO session_state (session_id, starting, updated_at) VALUES (?, 1, ?)',
      ).run(sessionId, event.at);
      return;
    }
    case 'session.started': {
      const p = event.payload as EventPayloads['session.started'];
      // A /clear belongs to a running process, so one sent before this process was spawned is
      // stale; one sent between the spawn and this event is not.
      db.prepare(
        `UPDATE sessions SET claude_session_id_at = @at,
           claude_session_id = COALESCE(@claudeId, claude_session_id),
           short_id = COALESCE(@shortId, short_id)
         WHERE id = @id`,
      ).run({
        claudeId: p.claudeSessionId,
        at: p.processStartedAt ?? event.at,
        shortId: p.shortId,
        id: sessionId,
      });
      // A new process: its context fill and limits are unknown until its first status line.
      db.prepare(
        `UPDATE session_state SET process_started_at = ?, starting = 0, start_failed = NULL,
           context_pct = NULL, rate_limits = NULL, context_at = NULL WHERE session_id = ?`,
      ).run(p.processStartedAt ?? event.at, sessionId);
      touch();
      return;
    }
    case 'session.observed': {
      const p = event.payload as EventPayloads['session.observed'];
      // The agents list only fills a missing id. It may still show the id from before a
      // /clear, and the SessionStart envelope of the clear is the authority for the new one.
      db.prepare(
        `UPDATE sessions SET claude_session_id = COALESCE(claude_session_id, @claudeId),
           short_id = COALESCE(@shortId, short_id)
         WHERE id = @id`,
      ).run({
        claudeId: p.claudeSessionId ?? null,
        shortId: p.shortId ?? null,
        id: sessionId,
      });
      db.prepare('UPDATE session_state SET observed = ? WHERE session_id = ?').run(
        json(p.observed),
        sessionId,
      );
      touch();
      return;
    }
    case 'session.state': {
      const p = event.payload as SessionStateWithNotice;
      db.prepare('UPDATE session_state SET word = ?, reason = ? WHERE session_id = ?').run(
        p.word,
        p.reason ?? null,
        sessionId,
      );
      if (p.notice !== undefined) {
        db.prepare('UPDATE session_state SET notice = ? WHERE session_id = ?').run(
          p.notice,
          sessionId,
        );
      }
      if (p.startFailed !== undefined) {
        db.prepare(
          'UPDATE session_state SET start_failed = ?, starting = 0 WHERE session_id = ?',
        ).run(p.startFailed, sessionId);
      }
      if (p.starting !== undefined) {
        db.prepare('UPDATE session_state SET starting = ? WHERE session_id = ?').run(
          p.starting ? 1 : 0,
          sessionId,
        );
      }
      touch();
      return;
    }
    case 'session.removed':
      db.prepare('DELETE FROM session_state WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      return;
    case 'hook.received': {
      const p = event.payload as EventPayloads['hook.received'];
      advanceActivity();
      if (p.hookEventName === 'Stop') {
        // A spooled Stop imported late never moves last_stop_at backwards.
        db.prepare(
          `UPDATE session_state SET last_stop_at = ?
             WHERE session_id = ? AND (last_stop_at IS NULL OR last_stop_at <= ?)`,
        ).run(event.at, sessionId, event.at);
      }
      if (p.hookEventName === 'UserPromptSubmit') {
        // The user sent a turn, so a notice about a missing first prompt no longer holds.
        db.prepare('UPDATE session_state SET notice = NULL WHERE session_id = ?').run(sessionId);
        // Only forward, so a spooled prompt imported late never rewinds it.
        db.prepare(
          `UPDATE session_state SET last_prompt_at = ?
             WHERE session_id = ? AND (last_prompt_at IS NULL OR last_prompt_at <= ?)`,
        ).run(event.at, sessionId, event.at);
      }
      if (p.hookEventName === 'SessionStart' && isNewProcessSource(p.data)) {
        // A new or resumed process: its context fill is unknown until its first status line.
        // Status lines older than this hook no longer count; an older hook changes nothing.
        db.prepare(
          `UPDATE session_state SET context_pct = NULL, rate_limits = NULL, context_at = ?
             WHERE session_id = ? AND (context_at IS NULL OR context_at <= ?)`,
        ).run(event.at, sessionId, event.at);
      }
      const cleared = p.hookEventName === 'SessionStart' ? clearedSessionId(p.data) : null;
      if (cleared !== null) {
        // /clear keeps the process but starts a new conversation with a new id; `open` resumes
        // by that id. An envelope older than the last start or clear changes nothing, and a
        // stopped or failed session has no process that could have run /clear.
        db.prepare(
          `UPDATE sessions SET claude_session_id = @claudeId, claude_session_id_at = @at
             WHERE id = @id
               AND (claude_session_id_at IS NULL OR claude_session_id_at < @at)
               AND NOT EXISTS (SELECT 1 FROM session_state
                 WHERE session_id = @id AND word IN ('stopped', 'failed'))`,
        ).run({ claudeId: cleared, at: event.at, id: sessionId });
      }
      touch();
      return;
    }
    case 'statusline.received': {
      const p = event.payload as EventPayloads['statusline.received'];
      // A status line older than the newest status line or than the current process (a spooled
      // envelope imported late) must not overwrite the live context fill and limits. Only status
      // lines set context_at: hooks run as parallel helpers, so a hook with a later at often lands
      // before the status line of the same turn, and gating on last_activity_at would drop it.
      const fresh = db
        .prepare(
          `SELECT 1 FROM session_state WHERE session_id = ?
             AND (context_at IS NULL OR context_at <= ?)
             AND (process_started_at IS NULL OR process_started_at <= ?)`,
        )
        .get(sessionId, event.at, event.at);
      advanceActivity();
      if (fresh === undefined) {
        touch();
        return;
      }
      db.prepare('UPDATE session_state SET context_at = ? WHERE session_id = ?').run(
        event.at,
        sessionId,
      );
      if (p.contextPct !== undefined) {
        db.prepare('UPDATE session_state SET context_pct = ? WHERE session_id = ?').run(
          p.contextPct,
          sessionId,
        );
      }
      if ('rateLimits' in p) {
        db.prepare('UPDATE session_state SET rate_limits = ? WHERE session_id = ?').run(
          json(p.rateLimits),
          sessionId,
        );
      }
      touch();
      return;
    }
    default:
      return;
  }
}

interface ActionDbRow {
  id: string;
  kind: string;
  status: string;
  params: string;
  steps: string;
  attempts: number;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function toActionRecord(row: ActionDbRow): ActionRecord {
  return {
    id: row.id,
    kind: row.kind as ActionKind,
    status: row.status as ActionStatus,
    params: parse(row.params),
    steps: parse(row.steps) as ActionStepRecord[],
    attempts: row.attempts,
    result: parse(row.result),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function applyActionEvent(db: Db, event: StoredEvent): void {
  switch (event.type) {
    case 'action.started': {
      const p = event.payload as EventPayloads['action.started'];
      db.prepare(
        `INSERT INTO actions (id, kind, status, params, steps, attempts, created_at, updated_at)
         VALUES (?, ?, 'pending', ?, '[]', 1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET attempts = attempts + 1, updated_at = excluded.updated_at`,
      ).run(p.actionId, p.kind, json(p.params), event.at, event.at);
      return;
    }
    case 'action.step': {
      const p = event.payload as EventPayloads['action.step'];
      const action = getAction(db, p.actionId);
      if (!action) return;
      const steps = [...action.steps, { name: p.name, result: p.result ?? null, at: event.at }];
      db.prepare('UPDATE actions SET steps = ?, updated_at = ? WHERE id = ?').run(
        json(steps),
        event.at,
        p.actionId,
      );
      return;
    }
    case 'action.finished': {
      const p = event.payload as EventPayloads['action.finished'];
      db.prepare(`UPDATE actions SET status = 'done', result = ?, updated_at = ? WHERE id = ?`).run(
        json(p.result),
        event.at,
        p.actionId,
      );
      return;
    }
    case 'action.failed': {
      const p = event.payload as EventPayloads['action.failed'];
      db.prepare(
        `UPDATE actions SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`,
      ).run(p.error, event.at, p.actionId);
      return;
    }
    default:
      return;
  }
}

function caseStateOf(db: Db, caseId: string): { state: CaseState; kind: CaseKind } | undefined {
  return db
    .prepare<[string], { state: CaseState; kind: CaseKind }>(
      'SELECT state, kind FROM cases WHERE id = ?',
    )
    .get(caseId);
}

/**
 * Moves a case to `to` when the one transition table allows it (spec 1.1) and runs `also` in the
 * same apply. An illegal or unknown case changes nothing: the service refuses those with 409
 * before it logs, so such an event can only come from an old or damaged log.
 */
function moveCase(
  db: Db,
  caseId: string,
  to: CaseState,
  at: string,
  also: () => void = () => undefined,
): void {
  const current = caseStateOf(db, caseId);
  if (!current || !canTransition(current.state, to, current.kind)) return;
  db.prepare('UPDATE cases SET state = ?, updated_at = ? WHERE id = ?').run(to, at, caseId);
  also();
}

function applyCaseEvent(db: Db, event: StoredEvent): void {
  const update = (sql: string, ...values: unknown[]): void => {
    db.prepare(sql).run(...values);
  };
  switch (event.type) {
    case 'case.opened': {
      const p = event.payload as EventPayloads['case.opened'];
      // Opening is not a transition; the same key never opens a second case.
      db.prepare(
        `INSERT OR IGNORE INTO cases (id, key, session_id, project_id, kind, state, tool_name,
           tool_use_id, input_hash, cwd, text, facts, counted, opened_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        p.caseId,
        p.key,
        p.sessionId,
        p.projectId,
        p.kind,
        p.state,
        p.toolName,
        p.toolUseId,
        p.inputHash,
        p.cwd,
        p.redactedText,
        json(p.facts),
        p.counted ? 1 : 0,
        event.at,
        event.at,
      );
      return;
    }
    case 'case.joined': {
      const p = event.payload as EventPayloads['case.joined'];
      const columns: Record<string, string | null> = {
        asker: null,
        identical: 'identical_count = identical_count + 1',
        'retry-parked': 'retry_count = retry_count + 1',
        'retry-denied': 'retry_count = retry_count + 1',
        'turn-stop': 'counted = 1',
      };
      // An unknown reason (a damaged or newer log) changes nothing.
      if (!Object.hasOwn(columns, p.reason)) return;
      const column = columns[p.reason] ?? null;
      update(
        `UPDATE cases SET ${column === null ? '' : `${column}, `}updated_at = ? WHERE id = ?`,
        event.at,
        p.caseId,
      );
      return;
    }
    case 'case.reopened': {
      const p = event.payload as EventPayloads['case.reopened'];
      // Open again, the case is no longer parked for any reason: `park_reason` set means the
      // case is parked now or was decided while parked (its decision goes through the PTY).
      moveCase(db, p.caseId, 'open', event.at, () => {
        update('UPDATE cases SET park_reason = NULL WHERE id = ?', p.caseId);
      });
      return;
    }
    case 'case.decided': {
      const p = event.payload as EventPayloads['case.decided'];
      moveCase(db, p.caseId, 'decided', event.at, () => {
        update(
          'UPDATE cases SET decision = ?, decided_at = ? WHERE id = ?',
          json(p.decision),
          event.at,
          p.caseId,
        );
      });
      return;
    }
    case 'case.delivered': {
      const p = event.payload as EventPayloads['case.delivered'];
      if (caseStateOf(db, p.caseId)?.state !== 'decided') return;
      update(
        'UPDATE cases SET delivered_at = ?, updated_at = ? WHERE id = ?',
        event.at,
        event.at,
        p.caseId,
      );
      // The release clock of a parked case starts at confirmed delivery (spec 1.4, 1.5). Only a
      // release still waiting for it: one with a clock keeps that clock (X6).
      if (p.releaseExpiresAt !== null) {
        update(
          `UPDATE releases SET expires_at = ?
             WHERE case_id = ? AND state = 'created' AND expires_at IS NULL`,
          p.releaseExpiresAt,
          p.caseId,
        );
      }
      return;
    }
    case 'case.closed': {
      const p = event.payload as EventPayloads['case.closed'];
      moveCase(db, p.caseId, 'closed-elsewhere', event.at, () => {
        update('UPDATE cases SET close_signal = ? WHERE id = ?', p.signal, p.caseId);
      });
      return;
    }
    case 'case.parked': {
      const p = event.payload as EventPayloads['case.parked'];
      moveCase(db, p.caseId, 'parked', event.at, () => {
        update('UPDATE cases SET park_reason = ? WHERE id = ?', p.reason, p.caseId);
      });
      return;
    }
    default:
      return;
  }
}

function applyReleaseEvent(db: Db, event: StoredEvent): void {
  switch (event.type) {
    case 'release.created': {
      const p = event.payload as EventPayloads['release.created'];
      db.prepare(
        `INSERT OR IGNORE INTO releases (id, case_id, session_id, input_hash, cwd, state,
           created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'created', ?, ?)`,
      ).run(p.releaseId, p.caseId, p.sessionId, p.inputHash, p.cwd, event.at, p.expiresAt);
      return;
    }
    case 'release.used': {
      const p = event.payload as EventPayloads['release.used'];
      // Used once: a second use changes nothing (spec 1.4).
      db.prepare(
        `UPDATE releases SET state = 'used', used_by = ?, used_at = ?
           WHERE id = ? AND state = 'created'`,
      ).run(p.usedBy, event.at, p.releaseId);
      return;
    }
    case 'release.expired': {
      const p = event.payload as EventPayloads['release.expired'];
      // A restart, a resume or a gone session also ends a used release (its same-call pass);
      // the TTL only ends an unused one.
      db.prepare(
        `UPDATE releases SET state = 'expired'
           WHERE id = ? AND (state = 'created' OR (state = 'used' AND ? <> 'ttl'))`,
      ).run(p.releaseId, p.reason);
      return;
    }
    default:
      return;
  }
}

function applyRuleEvent(db: Db, event: StoredEvent): void {
  switch (event.type) {
    case 'rule.added': {
      const p = event.payload as EventPayloads['rule.added'];
      db.prepare(
        `INSERT INTO rules (id, project_id, rule_text, version, added_at, removed)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id,
           rule_text = excluded.rule_text, version = excluded.version,
           added_at = excluded.added_at, removed = 0`,
      ).run(p.ruleId, p.projectId, p.ruleText, p.version, event.at);
      return;
    }
    case 'rule.removed': {
      const p = event.payload as EventPayloads['rule.removed'];
      db.prepare('UPDATE rules SET removed = 1 WHERE id = ?').run(p.ruleId);
      return;
    }
    default:
      return;
  }
}

/** Applies one event to the projection tables. Call inside the append transaction. */
export function applyEvent(db: Db, event: StoredEvent): void {
  if (event.type.startsWith('project.')) {
    applyProjectEvent(db, event);
  } else if (event.type.startsWith('session.') || event.type.endsWith('.received')) {
    applySessionEvent(db, event);
  } else if (event.type.startsWith('action.')) {
    applyActionEvent(db, event);
  } else if (event.type.startsWith('case.')) {
    applyCaseEvent(db, event);
  } else if (event.type.startsWith('release.')) {
    applyReleaseEvent(db, event);
  } else if (event.type.startsWith('rule.')) {
    applyRuleEvent(db, event);
  }
  // spool.damaged, integrity.changed, guard.restored, audit.refused, store.scrubbed and unknown
  // types change no projection.
}

/** Drops every projection row and applies the whole log again, in order. */
export function rebuildProjections(db: Db): void {
  db.transaction(() => {
    for (const table of PROJECTION_TABLES) db.prepare(`DELETE FROM ${table}`).run();
    for (const event of readEvents(db)) applyEvent(db, event);
  })();
}

interface ProjectDbRow {
  id: string;
  name: string;
  path: string;
  config: string | null;
  added_at: string;
}

export function listProjects(db: Db): ProjectRow[] {
  return db
    .prepare<[], ProjectDbRow>('SELECT * FROM projects ORDER BY added_at, id')
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      config: parse(r.config),
      addedAt: r.added_at,
    }));
}

interface SessionDbRow {
  id: string;
  project_id: string;
  task: string;
  branch: string;
  worktree_path: string;
  type: string;
  claude_session_id: string | null;
  short_id: string | null;
  mode: string | null;
  model: string | null;
  effort: string | null;
  created_at: string;
}

function toSessionRow(r: SessionDbRow): SessionRow {
  return {
    id: r.id,
    projectId: r.project_id,
    task: r.task,
    branch: r.branch,
    worktreePath: r.worktree_path,
    type: r.type as SessionType,
    claudeSessionId: r.claude_session_id,
    shortId: r.short_id,
    mode: r.mode,
    model: r.model,
    effort: r.effort,
    createdAt: r.created_at,
  };
}

export function listSessions(db: Db): SessionRow[] {
  return db
    .prepare<[], SessionDbRow>('SELECT * FROM sessions ORDER BY created_at, id')
    .all()
    .map(toSessionRow);
}

export function getSession(db: Db, id: string): SessionRow | undefined {
  const row = db.prepare<[string], SessionDbRow>('SELECT * FROM sessions WHERE id = ?').get(id);
  return row ? toSessionRow(row) : undefined;
}

interface SessionStateDbRow {
  session_id: string;
  word: string | null;
  reason: string | null;
  observed: string | null;
  last_activity_at: string | null;
  last_stop_at: string | null;
  process_started_at: string | null;
  starting: number;
  start_failed: string | null;
  context_pct: number | null;
  rate_limits: string | null;
  notice: string | null;
  updated_at: string;
}

export function getSessionState(db: Db, id: string): SessionStateRow | undefined {
  const r = db
    .prepare<[string], SessionStateDbRow>('SELECT * FROM session_state WHERE session_id = ?')
    .get(id);
  if (!r) return undefined;
  return {
    sessionId: r.session_id,
    word: r.word as StateWord | null,
    reason: r.reason,
    observed: parse(r.observed),
    lastActivityAt: r.last_activity_at,
    lastStopAt: r.last_stop_at,
    processStartedAt: r.process_started_at,
    starting: r.starting !== 0,
    startFailed: r.start_failed,
    contextPct: r.context_pct,
    rateLimits: parse(r.rate_limits),
    notice: r.notice,
    updatedAt: r.updated_at,
  };
}

export function getAction(db: Db, id: string): ActionRecord | undefined {
  const row = db.prepare<[string], ActionDbRow>('SELECT * FROM actions WHERE id = ?').get(id);
  return row ? toActionRecord(row) : undefined;
}

/** Every action of one kind, in any status, oldest first. */
export function listActionsOfKind(db: Db, kind: string): ActionRecord[] {
  return db
    .prepare<[string], ActionDbRow>('SELECT * FROM actions WHERE kind = ? ORDER BY created_at, id')
    .all(kind)
    .map(toActionRecord);
}

export function listPendingActions(db: Db): ActionRecord[] {
  return db
    .prepare<[], ActionDbRow>(
      `SELECT * FROM actions WHERE status = 'pending' ORDER BY created_at, id`,
    )
    .all()
    .map(toActionRecord);
}

interface CaseDbRow {
  id: string;
  key: string;
  session_id: string;
  project_id: string | null;
  kind: string;
  state: string;
  tool_name: string | null;
  tool_use_id: string | null;
  input_hash: string;
  cwd: string;
  text: string | null;
  facts: string;
  counted: number;
  identical_count: number;
  retry_count: number;
  decision: string | null;
  decided_at: string | null;
  delivered_at: string | null;
  close_signal: string | null;
  park_reason: string | null;
  opened_at: string;
  updated_at: string;
}

function toCaseRow(r: CaseDbRow): CaseRow {
  return {
    id: r.id,
    key: r.key,
    sessionId: r.session_id,
    projectId: r.project_id,
    kind: r.kind as CaseKind,
    state: r.state as CaseState,
    toolName: r.tool_name,
    toolUseId: r.tool_use_id,
    inputHash: r.input_hash,
    cwd: r.cwd,
    text: r.text,
    facts: parse(r.facts) as CaseFacts,
    counted: r.counted !== 0,
    identicalCount: r.identical_count,
    retryCount: r.retry_count,
    decision: parse(r.decision) as CaseRow['decision'],
    decidedAt: r.decided_at,
    deliveredAt: r.delivered_at,
    closeSignal: r.close_signal as CloseSignal | null,
    parkReason: r.park_reason as CaseRow['parkReason'],
    openedAt: r.opened_at,
    updatedAt: r.updated_at,
  };
}

export function getCase(db: Db, id: string): CaseRow | undefined {
  const row = db.prepare<[string], CaseDbRow>('SELECT * FROM cases WHERE id = ?').get(id);
  return row ? toCaseRow(row) : undefined;
}

/** The case with this `caseKeyString`, if one was opened. */
export function findCaseByKey(db: Db, key: string): CaseRow | undefined {
  const row = db.prepare<[string], CaseDbRow>('SELECT * FROM cases WHERE key = ?').get(key);
  return row ? toCaseRow(row) : undefined;
}

export interface CaseFilter {
  sessionId?: string;
  states?: readonly CaseState[];
  kinds?: readonly CaseKind[];
}

/** Cases oldest first; every given filter field must match. */
export function listCases(db: Db, filter: CaseFilter = {}): CaseRow[] {
  const where: string[] = [];
  const values: string[] = [];
  if (filter.sessionId !== undefined) {
    where.push('session_id = ?');
    values.push(filter.sessionId);
  }
  for (const [column, list] of [
    ['state', filter.states],
    ['kind', filter.kinds],
  ] as const) {
    if (list === undefined) continue;
    where.push(`${column} IN (${list.map(() => '?').join(', ') || 'NULL'})`);
    values.push(...list);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  return db
    .prepare<string[], CaseDbRow>(`SELECT * FROM cases ${clause} ORDER BY opened_at, id`)
    .all(...values)
    .map(toCaseRow);
}

/** True when the session has an open case of one of these kinds (one indexed lookup). */
export function hasOpenCase(db: Db, sessionId: string, kinds: readonly CaseKind[]): boolean {
  if (kinds.length === 0) return false;
  const row = db
    .prepare<string[], { one: number }>(
      `SELECT 1 AS one FROM cases WHERE session_id = ? AND state = 'open'
         AND kind IN (${kinds.map(() => '?').join(', ')}) LIMIT 1`,
    )
    .get(sessionId, ...kinds);
  return row !== undefined;
}

/** When a case of these kinds of the session last changed while not open, or null. */
export function lastLeftOpenAt(
  db: Db,
  sessionId: string,
  kinds: readonly CaseKind[],
): string | null {
  if (kinds.length === 0) return null;
  const row = db
    .prepare<string[], { at: string | null }>(
      `SELECT MAX(updated_at) AS at FROM cases WHERE session_id = ? AND state <> 'open'
         AND kind IN (${kinds.map(() => '?').join(', ')})`,
    )
    .get(sessionId, ...kinds);
  return row?.at ?? null;
}

interface ReleaseDbRow {
  id: string;
  case_id: string;
  session_id: string;
  input_hash: string;
  cwd: string;
  state: string;
  used_by: string | null;
  used_at: string | null;
  created_at: string;
  expires_at: string | null;
}

function toReleaseRow(r: ReleaseDbRow): ReleaseRow {
  return {
    id: r.id,
    caseId: r.case_id,
    sessionId: r.session_id,
    inputHash: r.input_hash,
    cwd: r.cwd,
    state: r.state as ReleaseState,
    usedBy: r.used_by,
    usedAt: r.used_at,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  };
}

export function getRelease(db: Db, id: string): ReleaseRow | undefined {
  const row = db.prepare<[string], ReleaseDbRow>('SELECT * FROM releases WHERE id = ?').get(id);
  return row ? toReleaseRow(row) : undefined;
}

// Widened to boolean, so the grace branch stays type-checked while the flag is off.
const claimGraceOn: boolean = RELEASE_CLAIM_GRACE_ON;

export interface ReleaseQuery {
  sessionId: string;
  inputHash: string;
  cwd: string;
  /** The `tool_use_id` of the call that asks; null when Claude Code gave none. */
  toolUseId: string | null;
  /** ISO time to compare expiry against. */
  now: string;
  /** Only releases of this case (a poll answer looks up its own case's release). */
  caseId?: string;
  /** Only releases created at or after this ISO time (this app run; spec 1.4). */
  createdFrom?: string;
}

/**
 * The release that covers this call (spec 1.4, 2.2 step 2): one already used by this
 * `toolUseId` within RELEASE_TTL_S of its use (a repeated check of the same call), else a
 * `created` one that has not expired. One used by another id is never returned, except within
 * RELEASE_CLAIM_GRACE_S while RELEASE_CLAIM_GRACE_ON is set (off: K9 passed).
 */
export function findRelease(db: Db, q: ReleaseQuery): ReleaseRow | undefined {
  const rows = db
    .prepare<[string, string, string], ReleaseDbRow>(
      `SELECT * FROM releases WHERE session_id = ? AND input_hash = ? AND cwd = ?
         ORDER BY created_at DESC, id DESC`,
    )
    .all(q.sessionId, q.inputHash, q.cwd)
    .map(toReleaseRow)
    .filter(
      (r) =>
        (q.caseId === undefined || r.caseId === q.caseId) &&
        (q.createdFrom === undefined || r.createdAt >= q.createdFrom),
    );
  const now = Date.parse(q.now);
  const sameCall = rows.find(
    (r) =>
      r.state === 'used' &&
      q.toolUseId !== null &&
      r.usedBy === q.toolUseId &&
      r.usedAt !== null &&
      now < Date.parse(r.usedAt) + RELEASE_TTL_S * 1000,
  );
  if (sameCall) return sameCall;
  const open = rows.find(
    (r) => r.state === 'created' && (r.expiresAt === null || Date.parse(r.expiresAt) > now),
  );
  if (open) return open;
  if (!claimGraceOn) return undefined;
  return rows.find(
    (r) =>
      r.state === 'used' &&
      r.usedAt !== null &&
      now - Date.parse(r.usedAt) < RELEASE_CLAIM_GRACE_S * 1000,
  );
}

/** True when a release of the session was ever used by this `tool_use_id` (spec 4.2 signal 4). */
export function releaseUsedBy(db: Db, sessionId: string, toolUseId: string): boolean {
  return (
    db
      .prepare<[string, string], { one: number }>(
        'SELECT 1 AS one FROM releases WHERE session_id = ? AND used_by = ? LIMIT 1',
      )
      .get(sessionId, toolUseId) !== undefined
  );
}

/** Ids of `created` releases whose expiry is at or before `now` (ISO), oldest first. */
export function dueReleaseIds(db: Db, now: string): string[] {
  return db
    .prepare<[string], { id: string }>(
      `SELECT id FROM releases WHERE state = 'created' AND expires_at IS NOT NULL
         AND expires_at <= ? ORDER BY created_at, id`,
    )
    .all(now)
    .map((r) => r.id);
}

interface RuleDbRow {
  id: string;
  project_id: string;
  rule_text: string;
  version: number;
  added_at: string;
  removed: number;
}

/** Every rule of a project, removed ones included (`removed: true`), oldest first. */
export function listRules(db: Db, projectId: string): RuleRow[] {
  return db
    .prepare<[string], RuleDbRow>('SELECT * FROM rules WHERE project_id = ? ORDER BY added_at, id')
    .all(projectId)
    .map((r) => ({
      id: r.id,
      projectId: r.project_id,
      ruleText: r.rule_text,
      version: r.version,
      addedAt: r.added_at,
      removed: r.removed !== 0,
    }));
}

/** When the session's latest `UserPromptSubmit` hook was logged, or null. */
export function lastPromptAt(db: Db, sessionId: string): string | null {
  const row = db
    .prepare<[string], { at: string | null }>(
      'SELECT last_prompt_at AS at FROM session_state WHERE session_id = ?',
    )
    .get(sessionId);
  return row?.at ?? null;
}
