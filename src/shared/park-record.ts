// A parked danger call, written by the hook helper or the guard while nobody can decide
// (deadline, app down, classify failed), one `<id>.json` per record in `parkedDir`. The app
// turns each into a `parked` case on the next start (spec 1.1). No full command text: SHA-256
// plus the redacted text (spec 3.5). Pure: the guard bundle inlines it.
import { redact } from './redact';
import { isSafeId } from './state-layout';

/** The one park reason for helper, guard and app (spec 3.5). */
export const PARK_REASON =
  'Paused for the user. Do not run it again or work around it. Stop and wait.';

export type ParkSource = 'helper' | 'guard';
export type ParkRecordReason = 'deadline' | 'app-unreachable' | 'classify-failed';

export interface ParkRecord {
  v: 1;
  id: string;
  at: string;
  sessionId: string;
  cwd: string;
  tool: string;
  toolUseId: string | null;
  inputHash: string;
  commandRedacted: string;
  ruleIds: string[];
  source: ParkSource;
  reason: ParkRecordReason;
}

const FIELDS = [
  'v',
  'id',
  'at',
  'sessionId',
  'cwd',
  'tool',
  'toolUseId',
  'inputHash',
  'commandRedacted',
  'ruleIds',
  'source',
  'reason',
];
const SOURCES: readonly unknown[] = ['helper', 'guard'];
const REASONS: readonly unknown[] = ['deadline', 'app-unreachable', 'classify-failed'];
const SHA256 = /^[0-9a-f]{64}$/;

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

/**
 * The record, or null when a field is missing, unknown or wrong (the id names the record's
 * file, so it must be a safe id). A `commandRedacted` that the
 * redaction helper would still change holds secret text, so the record is refused too.
 */
export function parseParkRecord(value: unknown): ParkRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const keys = Object.keys(r);
  if (keys.length !== FIELDS.length || !FIELDS.every((key) => Object.hasOwn(r, key))) return null;
  const { v, id, at, sessionId, cwd, tool, toolUseId, inputHash, commandRedacted, ruleIds } = r;
  if (
    v !== 1 ||
    typeof id !== 'string' ||
    !isSafeId(id) ||
    !isIsoTime(at) ||
    !isText(sessionId) ||
    !isText(cwd)
  )
    return null;
  if (!isText(tool) || !(toolUseId === null || isText(toolUseId))) return null;
  if (typeof inputHash !== 'string' || !SHA256.test(inputHash)) return null;
  if (typeof commandRedacted !== 'string' || redact(commandRedacted) !== commandRedacted) {
    return null;
  }
  if (!Array.isArray(ruleIds) || !ruleIds.every(isText)) return null;
  if (!SOURCES.includes(r['source']) || !REASONS.includes(r['reason'])) return null;
  return {
    v: 1,
    id,
    at,
    sessionId,
    cwd,
    tool,
    toolUseId,
    inputHash,
    commandRedacted,
    ruleIds: [...ruleIds],
    source: r['source'] as ParkSource,
    reason: r['reason'] as ParkRecordReason,
  };
}
