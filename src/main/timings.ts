// The M2 timings of holds, parks, releases, signatures, stalls and PTY delivery (spec 1.3, 1.4,
// 1.5, 2.2, 4.4). The one module for them; src/main/sessions/timings.ts keeps the M1 state
// detection timings. It imports only the pure signed-types module (the signature TTL lives
// there, so no src/shared file imports src/main), so the hook helper and the guard bundle it.
// Each constant has a source label: D = documented by Claude Code, O = our own choice.

/** D: Claude Code's default command hook timeout, written explicitly (spec 2.2, EV-H3, EV-H4). */
export const HOOK_TIMEOUT_S = 600;

/** O: the park comes this long before the hook timeout, so it always writes a record (EV-H5). */
export const PARK_MARGIN_S = 30;

/** O: one long poll; under the 30 s cap of the guard's `$.http.fetch` (spec 2.2, EV-I18). */
export const POLL_S = 20;

/** O: the asker's deadline after its start, hook timeout minus park margin (spec 2.2). */
export const HOLD_DEADLINE_S = HOOK_TIMEOUT_S - PARK_MARGIN_S;

/** O: a release expires this long after creation or confirmed delivery (spec 1.4). */
export const RELEASE_TTL_S = 300;

/** O: a signed answer or verdict is void this long after signing (spec 1.3); see signed-types. */
export { SIGNATURE_TTL_S } from '../shared/signed-types';

/** O: busy without any hook event this long is "stalled" (spec 4.4, user pick 12). */
export const STALL_AFTER_S = 600;

/** O: a held danger case is parked when its asker has not re-sent within this, from ready (spec 1.1). */
export const REJOIN_S = 2 * POLL_S;

/** O: a PTY turn is typed only after the attached terminal was quiet this long (spec 1.5). */
export const PTY_TYPING_PAUSE_S = 5;

/** O: the fallback window for a guard-claimed release if the tool_use_ids differ (spec 2.3). */
export const RELEASE_CLAIM_GRACE_S = 10;

/** O: K9 passed (the guard and PreToolUse see the same tool_use_id), so the fallback is off. */
export const RELEASE_CLAIM_GRACE_ON = false;

/** O: how long the danger button must be held to allow once (spec Done when 2). */
export const HOLD_MS = 1000;

/** O: a server-measured hold older than this cannot be claimed (M3 wave 1 spec A8). */
export const HOLD_MAX_AGE_MS = 10_000;

/** D: Claude Code's Bash tool limit when the call sets no `timeout` (spec 4.4). */
export const BASH_DEFAULT_LIMIT_S = 120;

/** O: `blocked / waiting` with no hook case this long opens a terminal-only case (spec 4.1, EV-H15). */
export const TERMINAL_ONLY_AFTER_S = 2;

/** O: one heartbeat log row per session per minute: about 60 rows an hour instead of about 1,300. */
export const HEARTBEAT_LOG_EVERY_S = 60;
