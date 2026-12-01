// Turns a hook envelope into an event of the log, for the hook route and the spool import alike.
import { resolve, sep } from 'node:path';
import type { HookReceivedPayload, StatuslineReceivedPayload } from '../../shared/events';
import {
  MEMORY_ONLY_FIELDS,
  type EnvelopeValue,
  type HookEnvelope,
} from '../../shared/hook-envelope';
import type { Db } from '../store/db';
import type { NewEvent } from '../store/event-rows';
import { listSessions, type SessionRow } from '../store/projections';

/** Case-insensitive on Windows, separators unified, no trailing separator. */
function normalizePath(path: string): string {
  const resolved = resolve(path).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function contains(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder + sep);
}

/**
 * The Orchtopus session an envelope belongs to: the one with this Claude session id, else the
 * one whose worktree contains the envelope's cwd (hooks such as SessionStart fire before the
 * adapter knows the id). With nested worktrees the innermost wins. Null when none fits.
 */
export function matchSessionRow(db: Db, envelope: HookEnvelope): SessionRow | null {
  const sessions = listSessions(db);
  if (envelope.sessionId !== null) {
    const byId = sessions.find((s) => s.claudeSessionId === envelope.sessionId);
    if (byId) return byId;
  }
  if (envelope.cwd === null) return null;
  const cwd = normalizePath(envelope.cwd);
  let best: { session: SessionRow; length: number } | null = null;
  for (const session of sessions) {
    const folder = normalizePath(session.worktreePath);
    if (contains(folder, cwd) && (best === null || folder.length > best.length)) {
      best = { session, length: folder.length };
    }
  }
  return best?.session ?? null;
}

/** The id of the session `matchSessionRow` finds. */
export function matchSession(db: Db, envelope: HookEnvelope): string | null {
  return matchSessionRow(db, envelope)?.id ?? null;
}

function numberOrNull(value: EnvelopeValue | undefined): number | null {
  return typeof value === 'number' ? value : null;
}

function statuslinePayload(fields: Record<string, EnvelopeValue>): StatuslineReceivedPayload {
  const payload: StatuslineReceivedPayload = {};
  // Absent keys stay absent, so a status line without them does not reset stored values.
  if ('contextPct' in fields) payload.contextPct = numberOrNull(fields['contextPct']);
  const limitKeys = ['fiveHourPct', 'fiveHourResetsAt', 'sevenDayPct', 'sevenDayResetsAt'];
  if (limitKeys.some((key) => key in fields)) {
    payload.rateLimits = Object.fromEntries(
      limitKeys.map((key) => [key, numberOrNull(fields[key])]),
    );
  }
  if ('model' in fields) {
    payload.model = typeof fields['model'] === 'string' ? fields['model'] : null;
  }
  return payload;
}

const MEMORY_ONLY: ReadonlySet<string> = new Set(MEMORY_ONLY_FIELDS);

/** The fields without the memory-only ones, which never enter the log. */
function withoutMemoryOnly(fields: Record<string, EnvelopeValue>): Record<string, EnvelopeValue> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !MEMORY_ONLY.has(key)));
}

/**
 * The event for an envelope; its id is the envelope id, so a second delivery is a duplicate.
 * `spooled` marks an envelope from the spool import: the projections never take a session id
 * from it.
 */
export function envelopeToEvent(
  db: Db,
  envelope: HookEnvelope,
  options: { spooled?: boolean } = {},
): NewEvent {
  const session = matchSessionRow(db, envelope);
  const base = {
    id: envelope.id,
    at: envelope.at,
    ...(session ? { sessionId: session.id, projectId: session.projectId } : {}),
  };
  if (envelope.mode === 'statusline') {
    return { ...base, type: 'statusline.received', payload: statuslinePayload(envelope.fields) };
  }
  const payload: HookReceivedPayload = {
    hookEventName: envelope.hook,
    data: {
      claudeSessionId: envelope.sessionId,
      fields: withoutMemoryOnly(envelope.fields),
      ...(options.spooled === true ? { spooled: true } : {}),
    },
  };
  return { ...base, type: 'hook.received', payload };
}
