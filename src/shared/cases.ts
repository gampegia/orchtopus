// The case model of the decision core (spec section 1.1): kinds, states, the one transition
// table, case keys, decisions, close signals, detector verdicts and releases.
// Pure: the guard bundle inlines it, so it imports nothing.

export type CaseKind =
  'permission' | 'question' | 'danger' | 'auto-block' | 'auto-paused' | 'stalled';

/** `decided` and `closed-elsewhere` are final; `parked` exists for danger cases only. */
export type CaseState = 'open' | 'decided' | 'closed-elsewhere' | 'parked';

/**
 * Every allowed state change (spec 1.1); anything else is refused with 409. Creating a case
 * (`open`, or `parked` for a spooled danger record) is not a transition, and neither is a
 * `PostToolUse` without a used release (same state, only `integrity.changed`).
 * `decided → decided` covers the deny retry count, an expired release and a new hold after an
 * expired release (ruling C4).
 */
export const CASE_TRANSITIONS: Readonly<Record<CaseState, readonly CaseState[]>> = {
  open: ['decided', 'closed-elsewhere', 'parked'],
  parked: ['open', 'decided', 'closed-elsewhere', 'parked'],
  decided: ['decided'],
  'closed-elsewhere': [],
};

/** True when the table allows `from → to`. With a kind, parking and unparking need `danger`. */
export function canTransition(from: CaseState, to: CaseState, kind?: CaseKind): boolean {
  if (!CASE_TRANSITIONS[from].includes(to)) return false;
  if (kind === undefined || kind === 'danger') return true;
  return to !== 'parked' && !(from === 'parked' && to === 'open');
}

/**
 * The unique key of a case. Derived kinds put their own id in `toolUseId`: `stop:<event id>`
 * (text question), `stall:<ISO time of the last event>`, `terminal:<observed at>`
 * (terminal-only); an auto-block uses the `PermissionDenied` `tool_use_id`. A `PermissionRequest`
 * has no `tool_use_id` (K7), so its key falls back to input hash, cwd and the asker's nonce.
 */
export interface CaseKey {
  sessionId: string;
  kind: CaseKind;
  toolUseId: string | null;
  inputHash: string;
  cwd: string;
  askerNonce?: string;
}

/**
 * The key as one string (JSON array form, so no id can fake a separator). With `toolUseId` set,
 * `inputHash`, `cwd` and `askerNonce` are not part of it.
 */
export function caseKeyString(key: CaseKey): string {
  if (key.toolUseId !== null) return JSON.stringify([key.sessionId, key.kind, key.toolUseId]);
  return JSON.stringify([
    key.sessionId,
    key.kind,
    null,
    key.inputHash,
    key.cwd,
    key.askerNonce ?? null,
  ]);
}

/** What the user chose on a card. `dismiss`: auto-block Dismiss, auto-paused Got it. */
export type Decision =
  | { kind: 'allow' }
  | { kind: 'allow-always'; rule: string }
  | { kind: 'deny'; note: string | null; stop: boolean }
  | { kind: 'answer'; answers: Record<string, string> }
  | { kind: 'dismiss' };

/** Signals that can end a case without a decision (spec 4.2). */
export type CaseSignalKind =
  | 'request-closed'
  | 'terminal-answer'
  | 'idle-without-stop'
  | 'tool-finished'
  | 'next-turn'
  | 'turn-stopped'
  | 'session-gone'
  // M3 wave 1 (A2): the user removed the session; lane 1 adds it to `VALID_CLOSE_SIGNALS`.
  | 'session-removed';

export type CloseSignal = CaseSignalKind | 'restart';

/** The detector's answer for one tool call. */
export type Verdict =
  | { kind: 'pass' }
  | { kind: 'hold'; ruleIds: string[] }
  | { kind: 'hard-block'; ruleId: string; reason: string };

/**
 * Who asks for a verdict (M3 wave 1, C3b and C3c): a tool call (the helper's `check` mode, the
 * guard's `tool.call`), the helper's skill check, or the guard's screen of another mod's
 * `process.run`. The new holds apply to `tool-call` only. The one list of hosts: the type, the
 * classify schema and the verdict check all read it.
 */
export const CLASSIFY_HOSTS = ['tool-call', 'skill', 'process-run'] as const;
export type ClassifyHost = (typeof CLASSIFY_HOSTS)[number];

export interface ClassifyInput {
  tool: string;
  input: unknown;
  cwd: string;
  worktree: string;
  projectId: string;
  /** Absent means `tool-call`. */
  host?: ClassifyHost;
}

export type Classify = (input: ClassifyInput) => Promise<Verdict>;

/** Release states (spec 1.4); the case stays `decided` whatever the release does. */
export type ReleaseState = 'created' | 'used' | 'expired';

/** The user's "allow once" for a danger case, bound to session, input hash and cwd. */
export interface Release {
  id: string;
  caseId: string;
  sessionId: string;
  inputHash: string;
  cwd: string;
  createdAt: string;
  /** Null until the PTY delivery of a parked case is confirmed (spec 1.5). */
  expiresAt: string | null;
  state: ReleaseState;
  /** The `tool_use_id` that claimed it. */
  usedBy: string | null;
}
