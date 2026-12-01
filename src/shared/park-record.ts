// A parked danger call, written by the hook helper or the guard while nobody can decide
// (deadline, app down, classify failed), one `<id>.json` per record in `parkedDir`. The app
// turns each into a `parked` case on the next start (spec 1.1). No full command text: SHA-256
// plus the redacted text (spec 3.5). Pure: the guard bundle inlines it.
import { redact } from './redact';
import { isSafeId } from './state-layout';
import { capText, isIsoTime, isSha256Hex, isText, TRUNCATED_MARKER } from './wire-values';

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
  /** The redacted command, at most `PARK_COMMAND_MAX` characters plus the truncation marker. */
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

/** 4 KiB of redacted command text (UTF-16 code units); a longer text is cut and marked. */
export const PARK_COMMAND_MAX = 4096;
const COMMAND_LIMIT = PARK_COMMAND_MAX + TRUNCATED_MARKER.length;

/**
 * The redacted command as a park record holds it: cut to 4 KiB plus the marker. A cut can land
 * inside `[redacted]` or right after `TOKEN=` or `--token`, which `redact` would change again
 * and `parseParkRecord` would refuse; then the cut moves back to the previous blank until
 * `redact` leaves the text as it is.
 */
export function capParkCommand(redacted: string): string {
  let capped = capText(redacted, COMMAND_LIMIT);
  if (capped === redacted) return capped;
  let end = capped.length - TRUNCATED_MARKER.length;
  while (redact(capped) !== capped) {
    end = Math.max(redacted.lastIndexOf(' ', end - 1), redacted.lastIndexOf('\n', end - 1), 0);
    capped = `${redacted.slice(0, end).trimEnd()}${TRUNCATED_MARKER}`;
    if (end === 0) break;
  }
  return capped;
}

/**
 * The record, or null when a field is missing, unknown or wrong (the id names the record's
 * file, so it must be a safe id). A `commandRedacted` over the cap, or one the redaction helper
 * would still change (it holds secret text), is refused too.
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
  if (!isSha256Hex(inputHash)) return null;
  if (
    typeof commandRedacted !== 'string' ||
    commandRedacted.length > COMMAND_LIMIT ||
    redact(commandRedacted) !== commandRedacted
  ) {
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
