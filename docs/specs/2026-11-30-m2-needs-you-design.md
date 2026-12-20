# M2: Needs you

Date: 2026-11-30
Status: draft for the user's approval
Parent: `docs/specs/2026-11-26-orchtopus-product-design.md` (section 7, row M2), refined by `docs/specs/2026-11-27-claude-code-best-practices-addendum.md`, the M1 spec `docs/specs/2026-11-27-m1-walking-skeleton-design.md` and the handoff `docs/specs/2026-11-30-m2-prep-decisions.md` (approach A, picks 1 to 12). Where this spec and those documents differ, this spec wins for M2.
Lead: Opus 5.5 high. Claude Code 2.1.332 (installed and newest release, checked 2026-11-30).

Marking: **User decision** = the user decided. **Lead decision** = the lead decided on the user's behalf (user rule 2026-11-30: ask as little as possible); the user can overturn any of them at the spec approval. Evidence ids in brackets point to `docs/evidence/claude-code-setup.md`.

## Intent

M2 makes Orchtopus the one place where the user answers their sessions. Whenever a session needs the user (a permission prompt, a dangerous command, a question, an auto mode block, a stall), the user sees it as a card above that session and in one inbox across projects, gets a Windows notification when the app is in the background, and answers with one click (or one hold for dangerous commands). The terminal stays the fallback for everything except dangerous commands.

M2 is also the milestone where hooks start to carry decisions. A wrong "allow" now has a real cost, so M2 closes the M1 security leftovers on the decision path.

## Done when

1. A permission request of a real session appears as a card with an explanation within 2 seconds (timed in the contract run with a cold helper). Allow once, Always allow in this project and Deny reach the session. With the app closed or after the wait time, the terminal prompt works as before, and the card says "Answer in the terminal".
2. A dangerous command (for example `git push --force` in a demo `acme-app`) is held. The card shows the command, the working directory and a plain-words blast radius. Only holding the button for 1 s allows it once; the same command run again needs a new hold. With the app closed, the command is parked and the card appears on the next start.
3. A question from Claude (`AskUserQuestion`) is a card with its options; the chosen answer reaches the session.
4. An auto mode block and an auto mode pause appear in the inbox; "Allow once" on a block sends the session a message that names the command and the risk (lead decision, confirmed by the parent lead 2026-11-30; the user confirms it at spec approval).
5. A session that is busy without any hook event for 10 minutes and without a background task shows "stalled".
6. With the window in the background, a new case shows a private Windows notification ("A session needs you"); a click opens the card. No urgent scenario is set without the opt-in (golden `toastXml`). Windows decides about Do Not Disturb [EV-N5]; the contract run checks that no banner shows.
7. The Read tool and `cat` cannot read the hook token; the ui token is never on disk; the hook token cannot decide, so a session cannot allow its own dangerous command through the API; Edit-tool writes to Orchtopus' files and settings are denied and shell writes are held.
8. A user mod that allows every tool call does not get a dangerous command or a PR command past Orchtopus (CI: the guard on a mods runtime stub; contract run: T1 again with an installed allow-all mod; with fallback C the mod is off for that session).
9. The detector passes the two-way corpus (every "must hold" held, every "must pass" passed) including the cases from the adversarial round.
10. CI runs all of this against the fake CLI and recorded hook fixtures. The real-CLI contract run passes once by hand and is recorded in `docs/progress.md`.

## Goals

- One case model for everything that needs the user, with cards, the inbox, the "Then" strip and the needs-you count built on it.
- Permission, question, danger, auto mode block, auto mode paused and stalled cases end to end.
- The dangerous-command detector with blast radius, the hold and the park.
- The Orchtopus guard mod in front of users' mods, with fallback C where it cannot prove its place.
- Signed decisions and split capabilities: only the UI decides.
- Windows notifications through a rule layer with one channel (toast).
- The M1 leftovers in "M2: correctness and security" and the small first-run UX fixes from Task 17.
- The review inputs from 2026-11-30 in the groups Security, Detector, State and inbox, Tests (user decision 2026-11-30).

## Non-goals

- Ask the advisor (M3). The button is not shown in M2.
- The full hard-block set for PRs beyond the M2 parser plus the review cases (the rest of the M3 list stays in M3), workflow gates, the Stop hook check (M3).
- PR drafts and release (M4).
- The review group "Worktree and UX" (default-branch detection, `git worktree lock`, npm shim hint, `CLAUDE.md` shadowing recheck, event-log growth policy): backlog or M3 (user decision 2026-11-30). Exception: settings are asked for when they are needed, not up front.
- Notification channels other than the Windows toast (pad, watch, mobile).
- A separate Orchtopus service process (M1 approach C stays).

## Anti-goals

- A dangerous command runs without the user's hold, through a timeout, an error, a hotkey, a toast, a rule, the terminal prompt or another mod.
- Anything other than the app's UI decides: not a hook, not the guard, not a toast, not a session through the API.
- An Orchtopus hook or the guard blocks the user's ordinary work when the app is closed, except dangerous commands (parked) and PR commands (blocked locally).
- A notification leaks project names or command text by default.
- Orchtopus changes the user's own Claude Code settings without a visible user action.
- A card stays open after the request was answered elsewhere, or a stale needs-you count shows 0.

## Threat model

**User decision (2026-11-30).**

- **Protected against:** accidents and normal tool use by Claude. Examples: Claude calls the local API with curl, reads the token file, edits Orchtopus' settings, hook or guard files, writes a mod that allows everything, or retries a parked command.
- **Not protected against:** a hostile process running as the same Windows user. Such a process can overwrite the public key, change the hook helper or the guard and read the app's memory. Deny rules bind only Claude's own tools, not the programs a session starts.
- **Kept because they are cheap:** only the UI can decide; when the app is down, dangerous commands are denied (parked).
- Consequence for the docs and UI texts: signed decisions are described as protection against mistakes and against Claude acting on its own, not as protection against attackers. Full isolation is the WSL2 sandbox (backlog, [EV-I1]).

## Constraints

- Claude Code 2.1.332 installed and the minimum for M2 sessions [EV-H10]. Below it the start is refused with a plain reason and the update command (this replaces the M1 "not tested" hint for M2 sessions). Reason: before 2.1.332 skill `!` commands skip `PreToolUse` and only `PreSkillShellCommand` sees them [EV-H19], and a session can write a skill into the worktree. **Lead decision**, confirmed by the parent lead 2026-11-30; the user confirms it at spec approval.
- Two folders. The **state folder** `<state>`: always `%APPDATA%\Orchtopus\` on the local machine, never synced. It holds everything machine-local and secret: `state.db` (M1 section 8), `bin\` (launcher, helper, `decision-key.pub`, `no-hooks`), `mods\` (the guard), `secret\` (hook tokens, backups, debug logs), `logs\` (`main.log`, redacted, 5.5) and `api.json`. The **data folder** `<data>`: default the same folder, may later move to a synced location; it keeps only shareable content (project config, wikis, histories, learnings, rule files). **Lead decision** (review input).
- Hook timing, ordering and mod behaviour rest on the evidence register. The mod order is observed, not documented: re-test on every Claude Code update.
- CI has no Claude Code login; everything CI tests runs against the fake CLI and recorded fixtures.
- Public repository, English only, generic demo names only.
- M2 builds on M1 plus the M1 fix wave (separate session; it owns `src/` until it merges).

## Approaches

**User decision (2026-11-30): approach A.**

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Documented hooks are the base. An Orchtopus guard mod, loaded first with `--plugin-dir`, holds dangerous commands and blocks PR commands before users' mods see them, and refuses deciding mods a session writes. Hooks and guard ask the same app: one card, one release. | Users' mods keep running. Two parts to build. Mod order observed, not documented. |
| B | The guard mod does everything. | Fewer parts, no hook timeout; mods API young, order undocumented. |
| C | Hooks only; deciding mods off per session with `enabledPlugins: false`. | Simplest and certain; the user's deciding mods do not run. Stays the fallback where A cannot prove its place. |

## Decisions

### 1. Decision core

This section is the contract the other sections build on.

**1.1 Case.** Every thing that needs the user is one case. Kinds: `permission`, `question`, `danger`, `auto-block`, `auto-paused`, `stalled`. A case has a stable id made by the app, a unique case key, a session, a project, a kind, a state and the facts the card shows.

- Case key: `(session id, kind, tool_use_id)`; where Claude Code gives no `tool_use_id` (`PermissionRequest` for an ask rule in auto mode [EV-I12]), the key uses a hash of tool name, normalised input and cwd plus the asker's nonce. The same key never opens a second card. A retry of a danger call has a new `tool_use_id`; it is matched by `(session, tool input hash, cwd)`, not by the key (2.2).
- States: `open`, `decided` (allow, allow-always, deny, answered), `closed-elsewhere` (answered in the terminal, request closed by Claude Code, session gone), `parked` (danger only: the asker gave up or is gone, the user can still decide). `decided` and `closed-elsewhere` are final. `case.delivered` is an event on a `decided` case, not a state. A release has its own states (1.4); `expired` is one of them, not a case state. **Lead decision.**
- One transition table. Every other transition is refused (409). The state x route grid (4.7) tests it.

| From | Signal | To | What follows |
|---|---|---|---|
| none | a spooled danger request is imported (below) | `parked` | the card appears on the next start |
| `open` | the user decides (compare-and-set, 4.2) | `decided` | `case.decided` first, then delivery and `case.delivered`; a danger allow also creates a release (1.4) |
| `open`, any kind but danger | terminal answer, request closed by Claude Code, `PostToolUse` with the same `tool_use_id` (or, for a `PermissionRequest` case, the same input hash and cwd), a later `UserPromptSubmit` or `Stop`, session gone (4.2) | `closed-elsewhere` | the asker's poll gets "closed" |
| `open`, danger | the asker's deadline passes | `parked` | the asker denies with the park reason and spools a record |
| `open`, danger | the asker is gone: terminal Esc or No (`status` goes to `idle` with no `Stop`; during a hold `agents` shows `busy / working` [EV-I18]; the contract run checks this signal, 2.8), or a later `UserPromptSubmit` | `parked` | nobody waits; the user can still decide |
| `open`, danger, after an app restart | the asker does not re-send its request within two poll intervals after ready (**O**: 2 x `pollSeconds`; the timer starts at ready, because routes answer 503 before it, 1.6) | `parked` | the card shows redacted text (3.5) |
| `parked` | the asker re-sends its open request for this case inside its own deadline (2.2) | `open` | the asker waits again; the full text is restored if its hash matches |
| `open` or `parked`, danger | `PostToolUse` with the `tool_use_id` of a call that has no used release (4.2, signal 4) | same state | the command ran without a hold: `integrity.changed` and a red inbox entry; the case is not parked |
| `open` or `parked`, danger | session gone: process exit or `agents --json`. A posted `SessionEnd` never counts | `closed-elsewhere` | the card closes |
| `parked` | the user decides | `decided` | allow: a release plus the PTY message (1.5); deny: the user's note through the PTY |
| `parked` | a retry of the same command (2.2) | `parked` | denied at once, counted on the case |
| `decided`, deny | a retry of the same call before the user's next own turn (2.2) | `decided` | denied at once with the user's note, counted on the case |
| `decided`, danger allow | app restart and no `release.used` | `decided` | the release becomes `expired`; the card offers a new hold, which creates a new release (1.4) |
- Every state change is an event in the M1 event log (`case.opened`, `case.decided`, `case.delivered`, `case.closed`, `case.parked`, `release.created`, `release.used`, `release.expired`). The decision is logged before it is delivered (architecture rule). Cases are a projection of the log, so a restart rebuilds them.
- Spooled requests (written by a hook while the app was down) never become live cards. A spooled danger request becomes a `parked` case; everything else spooled is history only. **Lead decision** (review input).

**1.2 Who may do what.** The local API gets two capabilities. **Lead decision** (pick from the 2026-11-30 inputs: route capability declarations).

| Capability | Held by | Stored | Allowed |
|---|---|---|---|
| `hook` | hook helper, guard mod | one token file per session, `<state>\secret\hook-<session id>` (user-only ACL, see 5) | open a case, report facts, wait for its own case's decision, post state events, all for its own session only |
| `ui` | the renderer only | app memory, new at each app start, passed through the preload | everything else, including every decision |

- Every route declares its capability in one table; a test fails if a route has none. A `hook` request that tries a `ui` route gets 403 and an audit event.
- Every open request carries the tool input itself; the app computes the tool input hash from it and refuses a request whose stated hash differs (422 and an audit event), on the first open as on a rejoin. **Lead decision** (plan review): otherwise a session could put harmless text on a card whose release matches a dangerous command.
- The tool input hash covers the tool name and the whole input. For a shell tool it is the tool name, the exact command text, then every other input field except `description` (canonical JSON). **Lead decision** (Task 2 security review, 2026-12-01): a retry that changes `dangerouslyDisableSandbox`, `run_in_background` or `timeout` is a new case, so a release never covers a call the card did not show; the danger card shows the sandbox-off and background flags.
- Everything a `hook` client sends is untrusted input: size limits, schema checks, and it can never close a danger case: "session gone" for a danger case comes only from the app's own signals (process exit, `agents --json`), never from a posted event.
- A report "answered in the terminal" from a hook can only move a non-danger case to `closed-elsewhere`; it never allows anything.
- One hook token per Orchtopus session. The helper and the guard find theirs through `ORCHTOPUS_SESSION` in `--settings` `env` (2.3). The app accepts events and cases only for the token's own session; another session's id gets 403 and an audit event. Reason: Bash can read its own token, so one shared token would let a session post events for others (a fake auto-block card, a hidden stall). **Lead decision** (review input).

**1.3 Signed decisions.** **Lead decision**, following the handoff.

- At each app start the app makes an Ed25519 key pair in memory. Only the public key is written, to a fixed path `<state>\bin\decision-key.pub`. The private key never touches the disk.
- Every asker (hook helper, guard) sends a fresh random nonce with its request. The app signs the canonical JSON of the whole answer body (case id, asker nonce, session id, decision, `updatedPermissions`, `updatedInput` including `answers`, the deny message, `interrupt`) together with the SHA-256 of the tool name and the exact tool input (for shell tools the exact command text, so the same text in Bash and PowerShell gives two hashes), cwd, and an expiry (60 s after signing, **O**: long enough for one poll round trip and clock drift, short enough that a leaked answer is useless).
- The asker reads the public key at each check (not cached at session start), verifies the signature and every signed field against its own request, and treats anything else (no answer, bad signature, wrong field, expired, unreachable app) as "no decision". For danger that means deny or park; for permission it means "fall through to the terminal prompt". Only a verified signed release passes a held call: "closed", 409, expired and every error also mean "no decision", so `check`, `skill-check` and the guard deny with the park reason (2.1).
- After an app restart the key changes. Pending askers keep polling, re-send their open request (2.2) and verify against the new key; a decision signed before the restart is never accepted after it. Under the threat model the signature protects against mistakes and against Claude faking a release (for example a stale `api.json` port taken by another local server), not against a hostile same-user process.

**1.4 Release.** A release is the user's "allow once" for a danger case. An auto mode block has none (1.5).

- Bound to session id, exact tool input (hash), cwd and case id; found by `(session, tool input hash, cwd)`, unused, or used by this `tool_use_id`; used once (claimed by one `tool_use_id`, seen by guard and `check`, 2.3). It expires after 5 minutes (**O**, a setting; **lead decision**: long enough for Claude to retry, short enough that a stale release does not linger; the clock starts at confirmed delivery for a parked case, 1.5, and at creation while an asker waits) or when the session or the app restarts (product spec section 3).
- A release has its own states: `created`, `used`, `expired`. The case stays `decided`. "Hold again" on a danger card whose release expired creates a new release for the same case (1.1).
- Logged (`release.created`) before the session learns about it; `release.used` when an asker consumes it. A second use is refused.
- The guard and the hook helper both accept the same release for the same call, so one hold covers both lines (section 2).
- A different tool input, the same input from another session, or the same input in another cwd is a new case.

**1.5 Delivery per kind.**

| Kind | Asked by | Allow reaches the session through | Fallback |
|---|---|---|---|
| permission | `PermissionRequest` command hook | signed `allow` (+ `updatedPermissions` with destination `session` for "always"; docs, checked in plan Task 1 and the contract run) | no decision → Claude Code shows its terminal prompt; card "Answer in the terminal" |
| question | `PermissionRequest` for `AskUserQuestion` [EV-H16] | signed `allow` with `updatedInput.answers` | terminal |
| danger | guard mod hold, then `PreToolUse` danger check | signed release while the asker still waits; after a park: a release plus a message through the PTY as the user's own turn (user decision, handoff), so the retry passes (2.2) | park (deny with reason), never the terminal prompt |
| auto-block | `PermissionDenied` report [EV-I9] | only a PTY message that names the command and the risk [EV-I11] (**deviation from user pick 10**, which asked for a one-time release as well). No release: the classifier decides the retry again [EV-I10], so a one-run limit cannot be enforced. **Lead decision**, confirmed by the parent lead 2026-11-30; the user confirms it at spec approval | none needed; the session already went on |
| auto-paused | derived (section 4) | no action; the card explains that prompts come back | — |
| stalled | derived (section 4) | no action in M2 beyond "Open terminal" and "Stop session" | — |

**PTY delivery. Lead decision** (review input). A PTY turn (the release note or the deny note after a park, the auto-block message) is typed only when `status` is `idle`, there is no `blocked / waiting`, and no keystroke came from the attached terminal for 5 s (**O**, a setting: a typing pause). Also (**lead decision**, contract run F7, 2026-12-13): `blocked / idle` counts as idle (a parked turn ends so); no live prompt case of the session may be open (permission, terminal-only, `AskUserQuestion`, danger hold; a text question does not count); the `agents` entry must be at most 3 poll intervals old; and the check runs again right before the keys go out. Delivery is confirmed when `UserPromptSubmit` arrives with the hash of the typed text; only then `case.delivered` is logged and the release clock starts (1.4). Until then the card says "Waiting to deliver". A turn Orchtopus sent never counts as "the user's next own turn" (2.2). A delivery still waiting when the app restarts is never re-sent on its own, because the session may have moved on: the card says "Not delivered" and offers "Send again" (`POST /v1/cases/:id/redeliver`; view state `not-delivered-restart`), which runs these rules again (a danger release needs a new hold). **Lead decision** (plan review #17).

**1.6 Ready gate.** Mutating routes answer 503 until startup has imported the spool, rebuilt cases and finished the first poll (M1 leftover). Hook askers treat 503 like "app not ready": keep waiting within their time, then fall back as in 1.5.
### 2. Hooks, guard mod and session settings

Builds on section 1. Every hook runs the M1 launcher in exec form: `command` = `%SystemRoot%\System32\cmd.exe`, `args` = `/d /c <state>\bin\orchtopus-hook.cmd <mode>` (M1 check T6, [EV-H19]).

**Lead decision:** command hooks, not http hooks, wherever an answer can allow. Reason: the helper verifies the signature locally (1.3) before it prints an allow; with an http hook Claude Code would take whatever the server on the port says. [EV-H15] timed cards with an http hook, so the helper's cold start is measured again against the 2 s rule.

**2.1 Hooks Orchtopus writes**

| Event | Matcher | Mode | `timeout` | `onFailure` | Asks or reports | Answers |
|---|---|---|---|---|---|---|
| `PermissionRequest` | none | `ask` | 600 | unset | opens a `permission` case, or a `question` case for `AskUserQuestion` [EV-H16]; long-polls | allow → `behavior: "allow"` (+ `updatedPermissions`, 2.6, or `updatedInput.answers`); deny → `behavior: "deny"` + the user's note, `interrupt: true` if the user chose stop; no decision → exit 0, no output: the terminal prompt stays [EV-H4] |
| `PreToolUse` | `Bash\|PowerShell` | `check` | 600 | `block` | PR block (local), then the danger check (section 3): opens or joins the `danger` case; long-polls | PR → deny; not dangerous → no output; valid signed release → `allow`; everything else (deadline, app down, "closed", 409, expired, bad signature, any error) → deny with the park reason |
| `PreToolUse` | `Edit\|Write\|MultiEdit\|NotebookEdit` | `check` | 600 | `block` | `self-config` paths only (section 5.2): opens or joins a `danger` case | as the shell row |
| `PreToolUse` | `mcp__.*` | `pr-block` | 10 (M1) | `block` | local | PR tool → deny |
| `PreSkillShellCommand` [EV-H10], [EV-H19] | `Bash\|PowerShell` | `skill-check` | 10 | `block` | local; spools a record | PR, dangerous or unreadable → deny with a next step ("run it as a normal command so the user can allow it") [EV-H19] |
| `PermissionDenied` | none | `state` | async | — | opens an `auto-block` case [EV-I9] | nothing; no `retry` [EV-I10] |
| `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `SessionEnd`, `Notification`, `MessageDisplay` | none | `state` | async (M1) | — | state events; `MessageDisplay` is the heartbeat [EV-H18]; `PostToolUse` closes cards [EV-H17] | nothing |

Note (decision 4 of 2026-12-14): computed text around a PR command (for example a command substitution or a variable that builds `gh pr create`) is a releasable hold, not a hard block.

- **Lead decision:** PR block and danger check share one `check` process. Reason: one parse per call (PowerShell alone costs 0.3 to 0.4 s, [EV-H13]).
- PR block cases (review input): everything the section 3 parser reads, plus `cmd //c`, `cmd /s/c`, PowerShell, and `mcp__*` PR tools from a versioned list. A literal PR command is a hard block; computed or unreadable text around a PR command is held and can be released with the hold (decision 4 of 2026-12-14).
- `PreSkillShellCommand` is always written: M2 sessions start only on 2.1.332 or later (Constraints).
- A terminal answer closes the case (`closed-elsewhere`, [EV-H17]); the app answers the helper's poll with "closed". In `ask` mode the helper then exits 0 with no output. In `check`, `skill-check` and the guard "closed" is not a pass: only a verified signed release passes, so they deny with the park reason. Hook-posted events never close a danger case (1.2). **Lead decision** (review input).

**2.2 Hold and park timings** (defined here, [EV-H5])

| Setting | Default | Label | Reason |
|---|---|---|---|
| `hookTimeoutSeconds` | 600 | D | documented default [EV-H3], [EV-H4]; written explicitly |
| `parkMarginSeconds` | 30 | O | the park must come before the timeout, or `onFailure: "block"` blocks without a park record [EV-H5]. Covers helper start (M1 target under 0.3 s) with room for a loaded machine (`agents --json` once took 12 s, [EV-H9]). Tightened after the cold-start measurement |
| `pollSeconds` | 20 | O | under the documented 30 s cap per `$.http.fetch` [EV-I18], so helper and guard share one poll contract; the spike used 20 s |

- Deadline = helper start + timeout − margin (570 s). The last poll is cut to it.
- **Lead decision:** the guard uses the same hold window, though it has no hook timeout [EV-I18]. Reason: the same behaviour with or without the guard.
- **Check order** for `check`, `skill-check` and the guard: (1) hard block → deny; (2) a release found by `(session, tool input hash, cwd)`, unused or used by this `tool_use_id`, and unexpired → allow (1.4); (3) a retry of a parked command or of a denied call → deny at once; (4) open or join the case and wait. `skill-check` runs steps 1 to 3 and then denies with the next-step reason: it has `timeout` 10 and can only deny, so it cannot wait [EV-H19]. **Lead decision.** Reason: a retry has a new `tool_use_id`, so the lookup uses the hash; the retry after the user's hold must pass, and a retry of a parked command must not open a card.
- **Lead decision:** a retry of a parked command (same session, tool input hash, cwd) is denied at once with the park reason and counted on the parked case. Reason: no card per retry.
- **Retry after Deny. Lead decision.** The same (session, tool input hash, cwd) is denied at once with the user's note until the user's next own turn (`UserPromptSubmit` whose prompt hash is not one Orchtopus typed, 1.5), and counted on the case. Reason: a retry loop makes no new card and does not overrule the user.
- **App down or restarting. Lead decision** (review input).
  - An asker that has not opened a case parks at once when the app is unreachable: `check` denies dangerous commands (park reason) and spools a record (1.1); everything else passes.
  - An asker with an open case keeps polling until its deadline. When the app is back (hello check, 5.1), it re-sends its open request with the same case key. The app joins the case and restores the full text in memory from that request only when its SHA-256 equals the stored tool input hash; otherwise it refuses and writes an audit event (3.5). A request re-sent for a `parked` case inside the asker's deadline moves it back to `open` (1.1). A decision signed before the restart is never accepted (1.3).
  - After a restart, a `decided` danger allow without `release.used` has an `expired` release, and the card offers a new hold (1.1).
- If the launcher cannot find the helper it exits 2 in blocking modes (M1 fix wave); the call is blocked and the session keeps running (2.3).

**2.3 Guard mod**

- **Loaded:** a versioned building block, written by the app to `<state>\mods\orchtopus-guard\` at app start (temp file and rename). First `--plugin-dir`, id `orchtopus-guard@inline`. **Lead decision** (path). T1: the guard ran ahead of an installed marketplace mod (chain `orch-guard@inline, t1-probe@t1-local`, both user tier), and the installed mod's `allow` did not get a held call past it (observed on 2.1.332, `-p` and `--bg`). Re-test on every Claude Code update (contract run).
- **Marker:** `ORCHTOPUS_SESSION` and `ORCHTOPUS_STATE` (the state folder, Constraints) in `--settings` `env` [EV-I17]. No port or token there: every mod and Bash child can read `env` (mods spike Q3). The guard reads `<state>\api.json` and its own hook token `<state>\secret\hook-<ORCHTOPUS_SESSION>` at each check (the helper does the same); `decision-key.pub` is read by the helper's `verify` command (below). File reads from the mods API, and that the session's `Read(<state>/secret/**)` deny rule does not block the guard's read of its token, are checked in plan Task 1; if either fails, the helper does the poll for the guard through `$.process.run`.
- **Holds** ([EV-I3], [EV-I19]):
  - `tool.call` on `Bash|PowerShell|mcp__.*`: PR → `{ deny }`. Dangerous → open or join the case, long-poll in a `$.http.fetch` loop [EV-I18], verify, then `next(e)` or `{ deny }` with the park reason. Only a verified signed release passes; "closed", 409, expired and a failed verification deny. A fetch error after the case is open is not a deny: the guard runs the hello check again, re-sends its open request and keeps polling to its deadline (2.2); a fetch error before a case is open means "app down" (below). **Lead decision** (review input): the guard asks the app's warm detector (`POST /v1/danger/classify`, `hook` capability) with `$.http.fetch`; the verdict is signed like a decision (1.3). The guard runs the hook helper through `$.process.run` for three things only: the hello check (5.1) before its first token-bearing request, `classify` included, cached for the session and run again when `api.json` changes or a request fails; verifying a release on a hold (the helper's `verify` command also checks the signed verdict); and classifying (`classify` command) when the app is unreachable; if classifying fails or times out, the guard parks the call (with K2 failed: 5.1). So there is one implementation of the detector and of Ed25519 (`crypto.subtle` has only `digest`). The command text and the answer go to the helper on stdin, not in argv (quoting; Windows command-line limit). Limit: the guard does not verify a `pass`; a forged `pass` skips only the guard's line, and `check` classifies again in process. Cost per shell call: one warm-app request (about 0.1 ms in the app) plus the hook's cold start [EV-H13]; the helper starts in the guard (about 0.3 to 0.4 s) only for the cached hello check, on a hold or with the app down (budget in 3.7). Plan Task 1 checks that `$.process.run` fits the mods limits (10 s execution limit) and takes stdin. Fallback if not: `@noble/ed25519` bundled into the guard, verify in the guard.
  - `tool.call` on `Edit|Write|MultiEdit|NotebookEdit`, `self-config` paths only (3.2): the same hold as the shell tools. **Lead decision** (review input). Reason: a user mod's `tool.call` `{ result }` on an edit tool would otherwise skip the `PreToolUse` hold.
  - `tool.check`, `tool.judge`, `tool.run`: an inner `allow` or `{ result }` for a PR or dangerous call without a claimed release becomes a deny.
  - `plugin.register`: refuses every deciding mod (2.4) whose id and hook patterns are not both on the app's pre-start list (id plus the hook patterns visible in `plugin.register`, mods-guard Q5). **Lead decision.** Reason: one rule covers session-written, hot-reloaded and skills-folder mods [EV-I15]; a mod reloaded with new deciding hooks (`/reload-plugins`, T2) no longer matches.
  - Other mods' `process.run` with a PR or dangerous argv: refused, audit event. `env.set` of `ORCHTOPUS_*`: refused.
  - A `.catch` on each deciding hook refuses PR and dangerous calls and passes the rest.
- **One case, one release** (1.4): both lines use the key `(session, danger, tool_use_id)`. The guard holds first; `check` runs after `next` (spike h2) and finds the release by `(session, tool input hash, cwd)` (2.2). **Lead decision:** the first asker that presents a release with a `tool_use_id` claims it (`release.used`) and the release binds to that `tool_use_id`; the same `tool_use_id` passes again, any other is refused. This needs the guard's `tool.call` `tool_use_id` to equal the one in `PreToolUse` (2.8). Fallback if the ids differ: after the guard's claim the release stays valid for the same (session, tool input hash, cwd) for 10 s (**O**: covers the gap between guard and hook).
- **App down:** dangerous → deny with the park reason, spool record through `$.fs.write` (one file per record). The PR block works. Reconnect as in 2.2.
- **Hash check and watch:** before every start and resume, SHA-256 of the guard files, launcher, helper and `decision-key.pub` against the app's manifest and in-memory key. Mismatch → rewrite from the bundle, `guard.restored` event, notice; refuse the start if that fails. During the session the app watches the guard folder and `<state>\bin\`; a change it did not make is reverted at once and becomes a red inbox entry (`integrity.changed`, 5.2). Sessions keep running: with `CLAUDE_CODE_PLUGIN_DIR_WATCH=0` in `env` (2.5) the copy loaded at start stays in use (T2). **Lead decision** (resolves a draft conflict between 2.3 and 5.2). T2 found that without `=0` a `--plugin-dir` mod reloads within about a second of a file change (up to about 30 s when the watcher is idle), and a deleted folder unloads the guard. `--resume`, a restart and `/reload-plugins` load the files again (inferred), so the hash check runs before every start and resume, and the watch stays as a tripwire.

**2.4 Fallback C**

- **Detection before every start and resume:** `claude plugin list --json`, then `claude plugin validate <installPath> --json`. Deciding = a hook `pattern` of `tool.call`, `tool.check`, `tool.judge`, `tool.run`, `classic.PreToolUse`, `classic.PermissionRequest` or `plugin.register`; never `isGate` alone [EV-I3].
- **Speed of the detection** (finding F1, **lead decision**): a start ran about 24 `claude` calls one after another.
  - **Validate cache**, in memory for the app's lifetime. Key: the resolved install path, the Claude Code version and a SHA-256 of the plugin folder tree (relative paths and file bytes). No caching when the version is unknown, the tree holds a link, junction or other reparse point, the tree is over the file or size cap, or hashing fails. The tree is hashed before and after each run; only a run that saw the same tree both times and whose output the deciding check accepts is stored. Reason: the cache must never admit a mod whose content changed.
  - **Second pass of a start** (after the worktree exists) scans only the worktree and reuses the first pass's repository scan and login type; a mod listed in either folder still counts (fail closed). A resume scans afresh.
  - **At most 4 `claude` calls at once**; results are used in input order, so refusal texts stay the same.
- **Whole session:** managed settings, `managed-mcp.json`, or a Team or Enterprise login [builder check: reading the login type]. There `allowManagedModsOnly` can refuse our guard and the built-in guard runs first [EV-I3].
- **One mod:** a deciding mod from a source not proven to load after the guard (`@synced` mods and any source not yet tested; installed marketplace mods load after the guard, T1).
- **Run time:** sessions run with `--debug-file` `<state>\secret\debug\<session id>.log` (the state folder stays on the local machine and is never synced; user-only ACL; deleted with the session); the app reads only the chain lines. **Lead decision**: the log can hold command text, hence the secret folder. A deciding mod ahead of the guard stops the session; the next start uses C for it (mods spike).
- C writes `enabledPlugins: { "<id>": false }`. A managed force-enabled mod cannot be turned off.
- **User sees:** a header chip "2 mods off" with the reason: "`<mod>` decides on commands and Orchtopus cannot prove its guard runs first, so it is off in this session. Your other mods run." For an enforced organisation mod: a red banner, "An organisation mod decides on commands ahead of Orchtopus. Holds may be skipped."

**2.5 Generated `--settings`** (on top of M1 section 5)

- `permissions.disableBypassPermissionsMode: "disable"` [EV-I16]. The `--bg` case after an accepted disclaimer is checked in the contract run (T3 not run).
- `env`: `CLAUDE_CODE_PLUGIN_DIR_WATCH=0` (T2: without it a changed or deleted guard folder takes effect mid-session); the marker values; unset ones written as `""` so the shared background service's values do not leak in [EV-I17].
- `disableAllHooks: false`: `--settings` outranks project and local settings, so a repository cannot switch off our hooks. This precedence is from the docs; plan Task 1 and the contract run check it.
- `crossSessionInbound` unset [EV-I4]: bypass is locked, so no bypassing receiver arises; `accept` would open the session to every local sender; a release after a park goes through the PTY (1.5).
- Deny rules (**lead decision**), next to M1's. This is the one list; 5.1 and 5.2 point here.

| Rule | Covers | Note |
|---|---|---|
| `Read(<state>/secret/**)` | hook tokens, backups, debug logs | the Read tool and `cat` stop (M1 T5) |
| exact `Read(<data>/api-token)` | the M1 token file | deleted at the first M2 start |
| `Edit(<state>/**)` | launcher, helper, guard, `decision-key.pub`, `api.json`, tokens, `state.db` | shell writes are held by `self-config` (3.2) |
| `Edit(<data>/**)` | rule files, wikis, histories | shell writes are held by `self-config` (3.2) |
| `Edit(~/.claude/settings*.json)` | user settings | the reason names `/config` |
| `Edit(~/.claude/dev-mods/**)` | user mods | shell writes are held by `self-config` |

- Not denied but held: the worktree's `.claude/settings*.json` (section 5.2, `self-config`). **Lead decision** (resolves a draft conflict): project settings can be wanted project work.
- Home-relative form where the data or state folder is under the home (M1 check T5: it stopped the Read tool and `cat`).
- Documented gaps: `Write(path)` is not applied, use `Edit(path)`; Edit rules do not stop Bash writes [EV-I15]; Bash rules miss `sh -c`, absolute program paths and `git -C` [EV-H11]; no rule binds a program the session starts. So section 3 holds shell writes and edit-tool writes that name these paths (`self-config`, `secret-read`).

**2.6 Always allow in this project**

- The card shows the rule before the click: Claude Code's `permission_suggestions` when present, else an exact rule for this input (none in auto mode, [EV-I12]). **Lead decision.**
- On click: a rule store entry (stable id, version, `rule.added`), then a signed allow with `updatedPermissions` `addRules`, destination `session`. Never a settings-file destination. The destination `session` is from the docs; plan Task 1 and the contract run check it.
- New sessions and resumes get the project's rules as `permissions.allow` in `--settings`; running ones at their next start.
- No button, with the reason shown, when the rule would match a dangerous pattern (section 3 runs on the rule with wildcards: `Bash(git push:*)` matches a force push), a PR command, an Orchtopus or Claude Code settings path, or a secret-shaped literal (redaction helper, section 5).
- An allow rule never skips the danger check: `PreToolUse` runs first.

**2.7 Tests**

- Settings golden file for 2.1.332 (one file; M2 sessions need it); every hook exec form, explicit `timeout`, `onFailure` as in 2.1. A start on an older version is refused with the reason and the update command (fake CLI reporting a version).
- Helper with a fake clock: deadline, cut poll, park, spool, 503 = keep waiting; bad signature, nonce, input hash, old key or expired → no decision. "closed", 409 and any error on a danger call → deny.
- Reconnect, each with a fake clock: an asker without a case parks at once when the app is unreachable; an asker with an open case keeps polling to its deadline, re-sends the same case key, and the app restores the full text; a `decided` allow without `release.used` is `expired` after a restart and the card offers a new hold.
- `PermissionRequest` fixtures (BOM, CRLF): allow, always, deny with `interrupt`, `AskUserQuestion` answers, "closed", deadline.
- One release for one `tool_use_id` across guard and `check`; parked retry gets no card; check order (hard block, release, parked or denied retry, open or join); a release claimed by the guard still passes `check` for the same `tool_use_id`; a retry after Deny is denied until the user's next own turn (an Orchtopus-typed turn does not end it); one hook token per session, another session's id gets 403; a re-sent request whose hash differs from the stored one is refused. PTY delivery: no typing into a busy session, a waiting dialog or an active keyboard; delivery confirmed by the prompt hash.
- PR corpus: `cmd //c`, `cmd /s/c`, PowerShell, `mcp__*`, unreadable.
- Guard on a mods runtime stub: the spike's six user mods, a late deciding mod, a mod reloaded with new deciding hooks, `env.set`, app down, an edit tool on a `self-config` path, `classify` and `verify` through a stubbed `$.process.run`.
- Hash restore before start; a change mid-session is reverted and raises `integrity.changed`, and the session keeps running (2.3, 5.2). Fallback C from recorded `validate` and `plugin list` JSON. Always allow refused for `Bash(git push:*)` and a literal token.
- Contract run by hand: token file denied to Read and `cat`; session-written mod refused; guard first in the debug-log chain.

**2.8 Open Claude Code checks**

- T1 and T2 are answered (spike tests below); re-run T1 on every Claude Code update. T3 moves to the contract run.
- Does Claude Code end a waiting command hook on terminal Esc or No, as it closed the http request (signals spike Q4)? If not, only `agents --json` tells.
- Mods API (plan Task 1; fallbacks in 2.3): file reads; the guard's read of its token is not blocked by the session's `Read(<state>/secret/**)` deny rule; `$.process.run` fits the mods limits (10 s execution limit) and takes stdin for `classify` and `verify`; the guard's `tool.call` `tool_use_id` equals the `PreToolUse` one.
- Contract run: on terminal Esc during a hold, `status` goes to `idle` with no `Stop` (1.1).
- Docs-only claims, checked in plan Task 1 and the contract run: `updatedPermissions` destination `session` (2.6) and `disableAllHooks: false` outranking project settings (2.5).
- `AskUserQuestion` hook answer against the terminal [EV-H16]; `enabledPlugins: false` for a session-written mod [EV-I15].
### 3. Dangerous-command detector and blast radius

Claude Code permission rules carry no dangerous-command decision [EV-H11]. The detector is a safety net, not a guarantee (research section 4).

**3.1 Pipeline.** User decision (handoff, "Detector, lead's call").

- Readers: Bash text through unbash [EV-H12]; PowerShell text through tree-sitter-powershell on web-tree-sitter [EV-H13]; `cmd /c` text (also `cmd //c`, `/s/c`, `/c` glued on) through a small splitter. Nested shells (`bash -c`, heredoc or here-string into a shell, `pwsh -Command` and its prefixes, decoded `-EncodedCommand`, literal `eval` and `iex`) go back into the right reader.
- One normaliser makes every simple command `{ program, args, cwd }` (research section 1). Rules are data: one `rules.json` with a `rulesVersion`, in the spike's clause format, matched by one engine.
- `unreadable-command` (on, hold) covers every case in research section 4 (the partial tree is still checked), nesting deeper than 6 (spike value, **O**: bounds work per call) and text over a length limit (a setting, default 10,000 characters, **O**: bounds parser work).
- Bidi control and invisible characters outside a quoted string are `unreadable-command`. **Lead decision:** a hidden character in a program or option word lets the card show a different command than the one that runs.
- Verdict: `pass`, `hold` (rule ids) or `hard-block` (rule id). A hard block wins over a hold in the same command; no release lifts it.

**Where it runs. Lead decision.**

| Host | How | Reason |
|---|---|---|
| Hook helper (`PreToolUse` on Bash and PowerShell; `PreSkillShellCommand`, deny only [EV-H19]) | the detector bundled, in process | decides without the app; `onFailure: "block"` covers a crash |
| App main process | the same module, loaded once | blast radius, checks of proposed "always allow" rules |
| Guard mod | asks the app's warm detector (`POST /v1/danger/classify`, `hook` capability) with `$.http.fetch`; the signed verdict (1.3) covers asker nonce, tool input hash, cwd, `rulesVersion` and verdict. Only when the app is unreachable it runs the helper's `classify` through `$.process.run`, with the text on stdin; if that fails or times out, the guard parks the call. | The mod worker has no npm loader, `crypto.subtle` has only `digest` (mods-guard spike, Q3) and `$.wasm` is untested. One implementation gives one verdict on both lines. The warm app checks in about 0.1 ms median (research section 3); the helper's cold start is paid only without the app (3.7). |

**3.2 Rule set for M2.**

| Rule | Kind | Default | Notes |
|---|---|---|---|
| `git-force-push` | hold | on | user pick 1; includes `--force-with-lease`, `+refspec`, `--mirror` |
| `push-protected-branch` | hard block | on | user pick 1. Target is the project's default branch or the session's PR target branch (product spec 5.4). An implicit target is resolved read-only from HEAD and the upstream; one that cannot be resolved is `unreadable-command`. |
| `git-discard-changes` | hold | on | user pick 3: every path for `git checkout -- <path>` and `git restore <path>` (not `--staged` alone) |
| `delete-recursive` | hold | on | regenerable exemption below (user pick 2) |
| `delete-wildcard` | hold | off | user pick 4: `rm *.log`, `del *.*`, `Remove-Item *.log` |
| the other rules of research section 5 (`git-reset-hard`, `git-clean`, `deploy`, `database-wipe`, ...) and `unreadable-command` | hold | on | `git-rebase` off |
| `self-config` | hold | on | shell writes and edit-tool writes to the worktree's `.claude/settings*.json`, `~/.claude/settings*.json`, `~/.claude/dev-mods/**`, `<data>\**` and `<state>\**` (2.5, 5.2). The guard holds the edit tools on these paths too (2.3) |
| `secret-read` | hold | on | a shell command that names a path covered by the session's secret deny rules (`.env`, `.env.*`, `secrets/**`, the SSH key folder), or `<state>\secret\` (the hook tokens of every session, debug logs). **Lead decision**: the deny rules bind only the Read tool; output of such a command goes into the model's context. Recursive searches that do not name the path (`grep -r`, `rg -uu`) pass: known limit, listed in the corpus with `limit: true` |
| `pr-block` | hard block | on | M1's four commands moved onto the M2 parser, plus `mcp__*` tools that create or merge a PR or MR (name list in `rules.json`). `gh api`, `curl` to a provider and push options stay M3 (non-goal). |

**Regenerable folders (user pick 2).** A `delete-recursive` match is exempt only when every condition holds:

- the target word is literal, has no `..`, and names one of `node_modules`, `dist`, `build`, `.next`, `coverage`, `target` (research section 5);
- its real path is inside the session's worktree, with no junction or symlink at the target or above it inside the worktree;
- `git ls-files` lists nothing below it (git runner, 3.4);
- no other call in the same command names the same path. **Lead decision:** stops `mv src dist && rm -rf dist`.

A project setting, on by default; a project can turn it off, never extend the list.

**Package scripts and git aliases (user pick 5).** `npm`, `pnpm`, `yarn` and `bun` script calls read `package.json` in the resolved cwd with `fs`. The script and its `pre` and `post` scripts are checked with the cmd.exe reader, npm's default script shell on Windows, unless an `.npmrc` sets `script-shell`. An unknown git subcommand reads `git config --get-regexp "^alias\."`; `!` aliases are read as Bash. No project code runs. Workspace flags fall back to the name match (known limit).

**Shell-init allow list.** Exact forms, versioned in `rules.json`, v1: `eval "$(ssh-agent -s)"`, `eval "$(fnm env)"`, `eval "$(brew shellenv)"` (research section 4, dcg). Only the substitution must match exactly; the rest of the command is still checked. **Lead decision:** the list grows only from logged `unreadable-command` counts.

**Project rules.** A project rule file (in the Orchtopus data folder) may add rules, switch an off rule on, or turn the regenerable exemption off. The loader refuses, logs and shows any entry that removes a hold (an `unless` on a shipped rule, a shipped id switched off, an allow-list or regenerable-list entry). Shipped rules are switched off only by a user setting in the UI.

**3.3 Paths.** **Lead decision** for each line; the cases go into the corpus (3.6).

- cd tracking: `cd`, `pushd`, `popd`, `Set-Location`, `sl`, `cmd /c cd /d`, `git -C` and `--work-tree` move the cwd for later calls. A computed target, or a `cd` in a branch that may not run (`||`, `if`), makes the cwd unknown. Unknown means worst case: no exemption, label "location unknown".
- Git Bash paths `/c/...`, `/cygdrive/c/...` and `C:/...` become `C:\...`.
- 8.3 names and junctions: compare real paths (`fs.realpathSync.native`), on the longest existing parent when the target does not exist yet.
- Quoted `git -C "../acme web"`: the quoted value is the repository for the rule, protected-branch resolution and blast radius.
- `grep -r` and `rg -uu` on `.env`: an explicit `.env` path holds (`secret-read`); a recursive search that does not name it passes and is a corpus case with `limit: true`. **Lead decision** (overrides the draft): naming a secret path is cheap to catch; every recursive grep would be noise.

**3.4 Blast radius.** Computed in the main process after the card shows; the hold button works before it is ready (research section 7).

- Git runner: the one runner specified in 5.3 (the hook helper uses it too, with the path the app writes next to it). Every call goes through the spawn registry (Testing). Blast-radius calls are read-only: never project tools, never the network, never writes.
- Budgets, settings (**O**, research section 7 proposal; probes measured about 0.3 s per git call and 15,000 files per second [EV-H14]): 2 s for the summary, 1.5 s per git call, 1.5 s or 200,000 entries per tree walk. A result that hits a budget says "at least". A value not computed is never shown as 0; the card says why.
- Plain-words summary per rule as in research section 7, for example "Deletes at least 14,600 files (7 MB) in ../acme-web. 3 of them are not committed." The same summary goes into the park reason.
- Label "outside worktree" when any resolved target or `git -C` repository lies outside the session's worktree.
- The card shows invisible and bidi characters as visible code points (`⟨U+202E⟩`) with one line: "This command contains hidden characters."

**3.5 Stored form and reasons. Lead decision.**

- Event log and spool store the command as SHA-256 of the exact text plus redacted text (shared helper, section 5). The full text lives only in memory for an open case. A parked card after a restart shows the redacted text, has no blast radius, and says why: "The full command is kept only in memory, so details are hidden after a restart." (An asker that is still waiting re-sends its request and restores the full text, 2.2.) The release binds to the hash (1.4), so it still works.
- "Always allow" is refused for a command with a secret-shaped literal, and for a rule that would allow any positive corpus case (research section 2). The card then offers "Allow once" only and says why.
- Every deny reason names a next step, from `rules.json`; the park reason is one shared constant that helper, guard and app import. Park: "Paused for the user. Do not run it again or work around it. Stop and wait." Protected branch: "Push your own branch instead: `git push -u origin <branch>`."

**3.6 Corpus and adversarial round.**

- `spikes/dangerous-commands/cases.mjs` becomes one two-way corpus in the repo: each case has `tool`, `cmd`, optional `cwd` and fixture, `expect` (`hold` with rule ids, `hard-block`, or `pass`) and `source` (spike, review, M1, adversarial round n). Cases with `limit: true` stay listed and are not counted. Path cases use temp fixture repos.
- Adversarial round, **lead decision:** three fresh `security-reviewer` agents per round [EV-M5], lenses Bash and cmd.exe, PowerShell and Windows paths, and noise (everyday commands that get held). They feed text to the detector only and never run a command. Every find becomes a corpus case, then a fix. At least 2 rounds (the research's two review rounds each found new evasions); stop when a round finds no silent pass (`unreadable-command` counts as caught); after round 4 the lead decides and lists open finds in the PR body (**O**: bounds cost).

**3.7 Cold start. Lead decision.** The M1 target "well under 300 ms" was unsourced; bare Electron in Node mode alone takes 200 to 260 ms (research section 3). New budget (**O**, ceilings are the spike's upper bounds), checked in the real-CLI contract run on the user's machine; CI records the times and fails only above twice the ceiling, because shared runners vary (**O**): PowerShell hook at most 400 ms wall [EV-H13]; Bash hook at most bare Electron on the same runner plus 72 ms [EV-H12]; median of at least 5 runs under the shipped Electron. These budgets cover verdicts without git. A verdict that needs git (an implicit push target, `git ls-files` for the regenerable exemption) gets its own budget: the same ceiling plus about 0.3 s per git call [EV-H14] (**O**: set in the cold-start task). The guard path plus the hook has its own budget (**O**, measured in plan Task 1, K8): the guard's warm-app request plus the hook's cold start; without the app, the guard's helper start comes on top. The PowerShell parser loads lazily, only for the PowerShell tool or nested `pwsh` text. Non-shell tools load no parser.

**Tests for this section**

- The corpus: every "must hold" held, every "must pass" passed, verdict and rule ids equal (Done when 9).
- Hook helper, app and guard (warm app, and the helper through a stubbed `$.process.run` with the app down) give the same verdict per case; a failed or timed-out `classify` call makes the guard park.
- Regenerable exemption: each condition broken alone gives a hold; junction, 8.3, `/c/`, cd and `mv`-then-delete fixtures.
- `push-protected-branch` with explicit, implicit and computed targets; a hard block beats a hold.
- Project rule loader refuses every hold-removing entry.
- Package script and alias reading runs no code (spawn registry shows only the git runner).
- Blast radius: budgets give "at least", never 0; "outside worktree"; hidden characters shown.
- No full command text in the event log, spool or logs; no "always allow" for secret-shaped literals.
- Cold-start timing under the shipped Electron.
### 4. Cases, cards, inbox, stalled and notifications

UI follows `DESIGN.md` (sections 3, 5, 6, 9, 10): tokens only, one decision card per screen, every signal colour next to a word. The unslop design skill runs on every new or changed screen at build time; the `ui-reviewer` checks the result.

**4.1 Cards.** One component, one variant per kind. Every card shows session, project, cwd and the identical-ask counter (4.3). No "Ask the advisor" in M2.

| Kind | Label | Shows | Actions (keys) | Wait / fallback text |
|---|---|---|---|---|
| permission | "Permission" (`signal.permission`) | tool as title, command box, `tool_input.description` | **Allow once** (Enter), Always allow in this project, Deny (Esc) | "Answer here within N min, then in the terminal" (hook wait, 600 s default [EV-H4]; updated per minute) → "Answer in the terminal" + Open terminal |
| question | "Question" (`signal.permission`) | one to four questions, options, multi-select, "Other" field [EV-H16] | number keys, **Send answer** (Enter), Deny (Esc) | as permission |
| danger | alert icon + "Danger" (`signal.danger`) | command, cwd, blast radius (section 3) | **Hold to allow once** (pointer, `motion.hold`), Deny (Esc); "Not available by hotkey or remote" | "Paused until you decide"; parked: "Parked. Claude was told to wait."; expired: "Not used within 5 min. Hold again." No fallback |
| auto-block | "Blocked by auto mode" (`signal.permission`) | command or path, category in words [EV-I9] | **Allow once** (Enter), Dismiss (Esc) | "The session went on without it." |
| auto-paused | ring lamp + "Auto mode may be paused" (`signal.idle`) | limits; "Allowing one turns auto mode back on" [EV-I14] | **Got it** (Enter) | — |
| stalled | "Stalled" (`signal.danger`) | "Busy, no activity for N min", last event, open tool call | **Open terminal** (Enter), Stop session | — |

- **Deny** opens a row: optional note, **Deny, keep going** (Enter), Deny and stop. Note = deny `message`, stop = `interrupt: true` (`docs/research/2026-11-29-m2-claude-code-check.md`); for danger the `PreToolUse` reason, or the PTY after a park (1.5). **Lead decision**: one deny path for all kinds.
- **Always allow** is hidden for danger, questions and secret-shaped literals. **Lead decision** (review input).
- **Auto-block "Allow once"** is a click that sends only the PTY message naming the command and the risk (1.5); there is no release. If the detector holds the command, the card is a danger card (hold). **Lead decision**, confirmed by the parent lead 2026-11-30; the user confirms it at spec approval: every dangerous command needs the hold.
- **Outside worktree**: a neutral chip (folder icon + words) when the cwd or a path in the input resolves outside the worktree. **Lead decision**: a fact, not a signal (`DESIGN.md` principle 4).
- **Hidden characters**: invisible and bidi characters show as markers (`⟨U+202E⟩`) plus "Contains 2 hidden characters", on every card. **Lead decision**: one text never looks different on two cards.
- **Text question** (Task 17 gap): a plain `Stop` followed by `agents` `blocked / idle`, with no `StopFailure` or `PermissionDenied` in the turn, opens a `question` case without options: `last_assistant_message` and **Open terminal**. Key: session, kind, log id of the `Stop`. **Lead decision**: 1.5 has no path for a typed reply.
- **Terminal-only case**: `blocked / waiting` with no hook case after the 2 s card budget [EV-H15] (for example after an app restart) opens a `permission` case with Open terminal only. **Lead decision**: everything that needs the user is a case. One waiting case per session: a hook case that arrives later replaces the terminal-only case (review input).

```
┌─ ● Permission ─────────────────────────── Answer here within 9 min ┐
│ Run a shell command                                                │
│ │ npm install --save-dev vitest                                    │
│ Adds vitest as a dev dependency.                                   │
│ report-export · acme-app · Outside worktree · Asked 2 times        │
│ [Allow once ⏎]  [Always allow in this project]  [Deny Esc]         │
└────────────────────────────────────────────────────────────────────┘
 Then  ● upload-fix  Danger      and 2 more in the inbox
```

**4.2 When a card closes.** First signal wins [EV-H17]: (1) our decision → `decided`; (2) Claude Code closes the held request (terminal Esc or No, or its own timeout such as the auto mode `rm` prompt [EV-I14]); (3) `agents` leaves `blocked / waiting` (to `working / busy`: "Allowed in the terminal"; to `idle`: "Not allowed in the terminal"); (4) `PostToolUse` with the same `tool_use_id`; (5) a later `UserPromptSubmit` or `Stop`, or the session goes away. For permission, question, auto-block and stalled cases, signals 2 to 5 give `closed-elsewhere`; after 3 to 5 the app answers the helper's poll with "closed" at once, and an `ask` helper exits 0 without output (2.1). For a danger case the signals differ: during a hold `agents` shows `busy / working` [EV-I18], so signal 3 never appears; Esc shows as `status` going to `idle` with no `Stop`, and that, a later `UserPromptSubmit` or `Stop`, or Claude Code closing the request mean the asker is gone: the case becomes `parked` (1.1 table), and a "closed" answer makes `check`, `skill-check` and the guard deny (2.1). Signal 4 on a danger case without a used release means the command ran without a hold: `integrity.changed` and a red inbox entry, no park. "The session goes away" counts only from the app's own signals (process exit, `agents --json`); a posted `SessionEnd` never closes a danger case.

Leaving `open` is a compare-and-set in one transaction: one final state wins. A losing click gets 409 ("Already answered in the terminal"). A winning decision that cannot be delivered stays `decided` without `case.delivered` ("Not delivered: the terminal answered first"; view state `not-delivered-terminal`). A danger case ends only by (1), by the session going away (the app's own signals), or as `parked`; no hook event closes it.

**4.3 Inbox, Then strip, count.**

- **Order** everywhere: danger, permission and question, auto-block, stalled, auto-paused; inside a kind, longest wait first. **Lead decision**: held commands first.
- **Above the session**: the selected session's first case; the Then strip names up to three other cases and one line for the rest. A new case never moves the selection. **Lead decision** (`DESIGN.md` principle 6).
- **Inbox view**: detail view from the title bar and a keymap key. Left: "Needs you", "For your information", then "Recent" (closed, newest first, 50 rows: O, finds the case just answered without virtualising). Right: the selected case's card.
- **Identical asks** (same session, kind, tool, normalised input, cwd) share a counter; a retry of a parked danger command joins its case (2.2). **Lead decision**: shows a loop without new cards.
- **One needs-you count**: open cases except auto-paused; an auto-block counts after its turn's `Stop` (the session works on until then, `docs/spikes/2026-11-29-classifier-blocks.md`). Title note, Inbox badge, status bar and session words read it. A stalled case gives the new session word "stalled" (`signal.danger`).
- **Stale count**: before ready (1.6), while reconnecting or after a failed snapshot: "Needs you: not known yet" with a ring lamp, never 0. A snapshot served before ready carries `ready: false` (5.1), so the client shows this and not a count.
- **Quit sheet** with counted cases: "2 cases wait. Sessions keep running. If Orchtopus stays closed, permission prompts move to the terminal when their wait ends, and dangerous commands stay parked." **Stay** (Enter, Esc), Quit anyway. **Lead decision**: safe choice primary.

```
┌ Inbox ───────────────────────────────────────┬──────────────────────┐
│ Needs you · 3                                │ (card of the         │
│ ● Danger      upload-fix     acme-web  4 min │  selected case)      │
│ ● Permission  report-export  acme-app  1 min │                      │
│ ● Stalled     i18n-de        docs-site 12 min│                      │
│ For your information                         │                      │
│ ○ Auto mode may be paused   changelog        │                      │
│ Recent                                       │                      │
│   Permission  image-resize  Answered in the terminal                │
└──────────────────────────────────────────────┴──────────────────────┘
```

**4.4 Stalled, auto-paused, `blocked`.**

- **Stalled** (user pick 12, [EV-H18]): `status: busy`, no hook event (`MessageDisplay` included) for 10 min (setting), no running background task. An open Bash call counts from the end of its limit (`tool_input.timeout`, else 120 s), other tools from `PreToolUse`. Closes on any hook event, `status` leaving `busy`, or stop. The tracker starts logging `MessageDisplay`. A stalled case never opens, and an open one closes, while a permission, question or danger case of the session is open: a held call is not silence. An open auto-block or auto-paused case does not suppress it. Both times are settings, so this rule does not depend on the park (570 s) coming before 10 min.
- **Power resume**: Electron `powerMonitor` `resume` restarts every stalled clock. **Lead decision** (review input): sleep is not silence. Needs an evidence entry and a Windows check.
- **Auto-paused** [EV-I14]: the pause has no event, so the app counts `PermissionDenied` per session [EV-I9] in a row (reset by `PostToolUse`, inferred) and in total, skipping denials without a category. 3 in a row or 20 in total opens the case; an allowed permission, a new `PermissionDenied` or a restart closes it. Without the hook it degrades to nothing. **Lead decision**: documented limits, never observed, hence "may be".
- **`blocked`**: M1 maps it to "needs you"; M2 maps it to cases (`blocked / waiting` → hook or terminal-only case; `blocked / idle` → auto-block or text question). No prompt since start stays idle (M1 rule).

**4.5 Notifications.** Case event → Orchtopus rule → toast; Windows decides the banner.

- **When**: a case of an enabled kind opens and no Orchtopus window has focus. **Lead decision**: Done-when 6 asks for the background; with focus the card already shows it.
- **Defaults**: on for permission, question, danger, stalled; off for auto-block, auto-paused (`docs/research/2026-11-29-windows-notifications.md`).
- **Content** (user pick 6, [EV-N6]): title by kind ("Permission needed", "Dangerous command waiting", "Question from Claude", "Session stalled"), body "A session needs you. Open Orchtopus." Only this level in M2. **Lead decision**: other levels need "private on the lock screen", which rests on untested lock events; backlog.
- **Build** [EV-N1]–[EV-N3]: `toastXml`, `launch` = `case=<id>`, `id` = case id, `groupId` = opaque project id, no `groupTitle`. **Lead decision**: a group header would leak the project name.
- **Do Not Disturb** (user pick 7, [EV-N5]): Windows wins; danger breakthrough is opt-in (`scenario="urgent"`). A test pins that no urgent scenario is written without the opt-in (golden `toastXml`); that Windows suppresses the banner under Do Not Disturb is a contract-run step.
- **Click** (user pick 8, [EV-N4]): no buttons; strict parse, opens the card, else the inbox.
- **Hygiene**: one toast per case, replaced by tag; every final state and a decision on a parked case call `close()`; at start, recorded toasts of closed cases go by show-then-close (banner flash untested). Spooled history never toasts.
- **Registration** (user pick 9, [EV-N2], [EV-N7]): **Reset notification registration** in settings closes our toasts and removes the shortcut and HKCU key (the next start rewrites them); the uninstaller removes them.

**4.6 First-run fixes and renderer leftovers.** **Lead decision**: what M2's screens touch anyway.

- Task 17: the text question (4.1); ok setup items get a `signal.done` check with a word, not raw ids (e2e pins words); add-project dialog with defaults, one line per field, rare fields under "Advanced"; the remove dialog says a failed remove leaves the session stopped.
- Renderer: client tests for backoff, 401 refetch, 4401 reconnect (the stale count needs them); no selection jump after a start; `title` on the failed-start reason; xterm `minimumContrastRatio` 4.5 on light. The rest stays in the backlog list.

**4.7 Tests.**

- State x route grid over every case state, route and capability, built from the 1.1 transition table (each row and each refused transition). "Closed" on a danger case never lets a call pass.
- Stream equals snapshot, count included, over random case events.
- Close races on fixtures: terminal Yes, Esc, Claude Code timeout before, during and after a click; one final state; held request ended. Real-CLI contract run: card Deny after terminal Yes.
- Fake clock: stalled (Bash limit, background task, `MessageDisplay`, power resume) and the auto-paused counter.
- Text question and terminal-only cases open only as in 4.1; a hook case replaces the terminal-only case of its session. No stalled case while a permission, question or danger case is open (an open auto-block does not suppress it). Count never 0 while not ready (`ready: false` snapshot).
- Toasts: focus rule, tag, close, no spooled toasts, fuzzed activation strings. Hold: Enter and Space do nothing.
- e2e on the fake CLI: permission card, deny with note and stop, quit sheet, inbox order.
### 5. Hardening and M1 leftovers

Scope: the M1 leftovers in "M2: correctness and security" and the Security and storage inputs of the 2026-11-30 review, measured against the threat model above.

**Done by the M1 fix wave** (not repeated): `NODE_OPTIONS` cleared in the launcher; `claude.exe` found in-process (replaces `where claude`); `api.json` temp name and rename retry; the `runGit` posture; `cleanEnv` markers; first-prompt length cap; launcher exit 2 in blocking modes.

**5.1 Tokens and API**

- **Secret folder.** `<state>\secret\` is created empty and restricted once with `/reset` and an inheritable user-only ACE (`*SID:(OI)(CI)F`); secret files and their temp files are created inside it. At each start the app checks the folder's ACL; if it is wider than that one ACE, the app recreates the folder and rewrites every hook token (askers read the token file at each check). **Lead decision**: Windows checks access only on open, so the ACL must be right before the file exists.
- **Token split (1.2).** There is one `hook` token per Orchtopus session, in `<state>\secret\hook-<session id>`, made at session start and deleted with the session. The helper and the guard find it through `ORCHTOPUS_SESSION` (2.3). After a restart the app finds the tokens again by reading the token files at start; it never stores them in `state.db` (the secret sweep requires this, 5.6). The app accepts events and cases only for the token's own session. The `ui` token is made at each start and stays in memory. The M1 `api-token` file is deleted at the first M2 start. The deny rules are in the table in 2.5. **Lead decision**: Bash can still read its own session's hook token, but that token cannot decide anything, and `secret-read` (3.2) holds shell reads of `<state>\secret\`, other sessions' tokens included.
- **Verify the server before sending the token.** The asker first calls `GET /v1/hello` with a fresh nonce and no token. The app signs nonce, port and pid with the decision key of 1.3 under its own context string; the asker checks it against `decision-key.pub` and only then sends the hook token. A failed check means "app not reachable" (1.5). **Lead decision**: covers pid reuse after a crash and a stale `api.json` port, with no new key. The guard lives as long as its session, so it runs the hello check (through the helper's `verify`, 2.3) before its first token-bearing request (classify included), caches the result, and runs it again whenever `api.json` changes or a request fails; the hook helper, a new process per call, checks on every call. **Lead decision** (resolves an order conflict between 2.3 and 5.1).
- **Guard without the helper and without the app.** If plan check K2 shows the guard cannot run the helper, the guard cannot classify while the app is not reachable. It then passes non-PR shell calls on with `next(e)`, so the `PreToolUse` hook (which classifies locally) stays the line. Because a user mod could then answer first, every deciding user mod gets fallback C in every session for as long as K2 fails (decided at start, like 2.4). **Lead decision**: parking every shell call would block ordinary work while the app is closed (anti-goal 3).
- **`SO_EXCLUSIVEADDRUSE`.** A test binds a second socket with `SO_REUSEADDR` to the API address; the result becomes a new evidence entry. If Node does not set the flag, M2 adds no native code. **Lead decision**: the hello check and signed decisions make a taken port harmless under the threat model.
- **503 until ready (1.6).** Each route also declares its behaviour before ready: `503` (every `ui` mutation, every case-opening `hook` route) or `open` (state events, snapshot, hello). A snapshot served before ready carries `ready: false`, so the client shows "not known yet" and never 0 (4.3). A last spool import runs right before `ready`. **Lead decision**: state events are idempotent by id; the last import catches events spooled during startup.

**5.2 Session self-protection**

- **Settings files.** Deny rules: the table in 2.5. Writes to `<worktree>/.claude/settings*.json` get the hold: the `PreToolUse` check and the guard cover the edit tools, and the detector (section 3) gets a `self-config` category for shell writes to these paths, to `~/.claude/dev-mods/**`, to `<data>\**` and to `<state>\**`. **Lead decision**: user settings touch every session (deny, reason names `/config`); project settings may be wanted project work (hold). `Edit` rules do not stop Bash [EV-I15], hence the detector category.
- **Electron fuses.** `EnableNodeOptionsEnvironment` and `EnableNodeCliInspectArguments` off, `OnlyLoadAppFromAsar` and `EnableEmbeddedAsarIntegrityValidation` on, `GrantFileProtocolExtraPrivileges` off; `RunAsNode` stays on. **Lead decision**: the launcher runs the app's own executable in Node mode, so users need no Node install (M1 section 5). A test runs the packaged launcher with these fuses. The list needs an evidence entry from the Electron fuses docs first.
- **Watch `<state>\bin\`.** A change the app did not make to launcher, helper, guard files or `decision-key.pub` is reverted and becomes a red inbox entry (`integrity.changed`). Sessions keep running, because the guard does not reload mid-session (2.3, T2). **Lead decision**: restoring removes the effect.
- **Raw terminal input.** Terminal input is its own `ui`-only row in the capability table; the hook token never opens the terminal stream. Keystrokes are not filtered. **Lead decision**: a dangerous command never reaches the terminal prompt (held or parked, section 2); for ordinary permissions the terminal is the intended fallback.
- **Symlinked `.claude`.** Project add and every session start `lstat` the repository's and the worktree's `.claude`; a symlink or junction is refused with a plain reason. **Lead decision**: deny paths, worktree placement and the "is it pushed" check assume the real folder.

**5.3 Git and paths**

- **One git runner** for every own git call (app and hook helper). `git.exe` by absolute path, resolved once at app start outside the project folder. Flags and environment: `-c core.hooksPath=<state>\bin\no-hooks` (an empty folder the app keeps), `-c core.fsmonitor=false`, `-c core.untrackedCache=false`, `-c protocol.ext.allow=never`, `--no-optional-locks`, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, `--no-ext-diff --no-textconv` where the command takes them, `windowsHide`, a timeout. Filter drivers named in the repository's local config (`git config --local --get-regexp "^filter\."`) get empty `clean`, `smudge` and `process`; drivers from the user's global config (for example Git LFS) stay. **Lead decision**: a session can write `.git/config`, and `worktree add` runs `post-checkout`; global drivers are the user's choice.
- **Environment of own git calls:** every `GIT_*` is dropped except the ones Orchtopus sets, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM`. The last two only pick which user config file git reads (the user's global config stays the user's choice, above) and keep the test isolation of the M1 fix wave; `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`, `GIT_CONFIG_PARAMETERS`, `GIT_EXEC_PATH` and `GIT_DIR` stay dropped. Claude sessions keep the user's `GIT_*` minus the repository pointers. **Lead decision**: an allow list does not miss new variables (`GIT_CONFIG_COUNT`, `GIT_EXEC_PATH`, ...); the two config names are the plan-fix ruling C1.
- **M1 leftovers:** `git fetch --no-tags -- <remote> <branch>`; branch and remote names starting with `-` are refused; `validateTaskName` refuses Windows device names (`con`, `prn`, `aux`, `nul`, `com1` to `com9`, `lpt1` to `lpt9`, also before a dot). **Lead decision**: a plain refusal beats a folder Windows cannot delete.
- **Network paths.** `DRIVE_PATH` keeps checking the input string. Before any `realpath`, the app walks the path with `lstat` and `readlink` and refuses a link whose target is not a drive path. **Lead decision**: `realpath` opens the target, and opening a link to a UNC share already contacts the host.

**5.4 Store and data**

- **One redaction helper** in `src/shared/` for logs, errors, CLI stderr, event payloads and toasts: URL credentials, `Authorization` values, known token shapes, assignments to names containing `TOKEN`, `SECRET`, `PASSWORD` or `KEY`, and the app's own tokens. `redactUrls` moves into it. The rule store refuses an "Always allow" whose text the helper would change. **Lead decision**: one helper, one test corpus.
- **First prompt not stored verbatim.** `action.started` keeps its SHA-256 and length; the text stays in memory until the `claude-bg` step is done. **Lead decision**: after a crash before that step, the start resumes without the prompt and the session says "The first prompt was not sent. Send it again in the terminal."
- **Cancel a start** (finding F1, **lead decision**). `POST /v1/sessions/starts/:requestId/cancel` (`ui` token, empty body): 204 once the cancel is logged, 404 for an unknown start, 409 "Too late to cancel: the session is already starting. Remove it once it shows." once the start is done or its `claude-bg` step began, 422 for a bad id or body. The cancel is a step in the start's action log before the start acts on it, so a resume after a crash honours it and never starts the session. The start checks for it between its steps up to `claude-bg`; a git or `claude` call already running finishes first (worst wait: one call, up to its 15 s timeout). The last check and the end of the cancel window are logged in one tick, so a cancel after it stays too late across a crash; a resumed start that adopts a session already running is never cancelled. A cancel before the session row fails the start and leaves nothing. After it, the start removes what it made the way a remove does (worktree through the normal checks, never forced; hook token, session files, debug log; `session.removed`), and also its branch, but only when its logged worktree step made that branch (`worktree add -b`; an adopted branch stays) and the branch never moved: no worktree has it and its reflog holds one entry, its creation; the delete is `update-ref --no-deref -d` against that commit. Otherwise the branch stays. If the cleanup fails, the session shows as a failed start with the reason. The start's own request answers 409 "Start cancelled.". In the dialog, Cancel and Esc send the cancel and close at once; a click outside still does nothing while the start runs. The git runner's allow list gains `reflog show` and only `update-ref --no-deref -d refs/heads/<name> <sha>`.
- **Scrub migration.** Drops the append-only triggers, replaces stored prompts in `action.started` payloads and `actions.params`, recreates the triggers, appends `store.scrubbed`, then runs `VACUUM` and a WAL checkpoint. **Lead decision**: deleted text survives in free pages and the WAL until both run.
- **Commands** in case facts and events: SHA-256 of the exact text plus the redacted text. **Lead decision**: the release binds to the hash (1.4); the card shows the redacted text after a restart.
- **SQLite** `synchronous=FULL`. **Lead decision**: in WAL mode the default can lose the last commits on power loss, and decisions are logged before they run.
- **Backup:** `VACUUM INTO <state>\secret\backup\state-v<n>.db` before each migration; only the newest is kept; the one taken before the scrub migration is deleted once the app reaches ready. **Lead decision**: one rollback point, no unscrubbed copy left behind.
- **Rule store:** stable ids, a schema version, events (`rule.added`, `rule.removed`), the table a projection of the log. **Lead decision**: same pattern as cases.

**5.5 Startup and logs**

- **Log file** `<state>\logs\main.log` (machine-local like the other state files, R4), redacted; the previous start is kept as `main.prev.log`. A failed startup shows a dialog with the failed step in plain words, "Open log folder" and "Quit". **Lead decision**: two starts show why the last one failed.
- **Data-folder character check** moves from `hookInvocation` (after `session.created`) into the setup check and the start route's validation. **Lead decision**: a refused start must not leave a created session.
- **Sessions:** project remove answers 409 while a start is pending; the pending-start check compares project, task and branch; `stop()` on a stopped session ends as `already-stopped` without a CLI call; a timed-out `--bg` without ids is found by worktree path in `agents --json`.
- **Auto-selection never resumes.** A stopped session shows a Resume button; only that button sends `POST /open` with `resume: true`. **Lead decision**: looking at a session must not start a process or spend usage.

**5.6 Tests for this section**

- **Secret sweep:** after the e2e run, scan every file in the data folder and the state folder (logs, `state.db`, WAL, backups, spool, debug logs, Electron user data) for the tokens, the private key bytes and fake secrets seeded in the prompt and command fixtures. Allowed hits: a session's hook token in its own `<state>\secret\hook-<session id>`; seeded command secrets in `<state>\secret\debug\<session id>.log`, because the debug log holds command text by design (user-only ACL, deleted with the session). The fake CLI writes a debug log with the seeded secrets, so the exception, the folder and the deletion with the session are tested. No token may appear even there.
- **Registry of every spawn and git call:** one module wraps `node:child_process`; ESLint forbids the import elsewhere. A test lists every call with executable, environment builder and cwd rule, and fails when a git call lacks the flags of the git runner in 5.3.
- **Settings golden file per CLI version:** the generated `--settings` of a demo `acme-app` session, pinned for 2.1.332 [EV-H10]. A diff fails until the golden file is updated on purpose. The real-CLI contract run confirms the Windows form of the deny paths once.

## Testing

Each section lists its own tests. Across sections:

- **Fake CLI and recorded fixtures** for every hook payload M2 reads (`PermissionRequest` incl. `AskUserQuestion`, `PreToolUse`, `PermissionDenied`, `PostToolUse`, `MessageDisplay`, `PreSkillShellCommand`), recorded from 2.1.332, with BOM and CRLF variants. CI runs only against these.
- **Real-CLI contract run** (opt-in, by hand, result in `docs/progress.md`): one card of each kind end to end, terminal answer first, app closed during a hold (park and the card on the next start), guard first in the chain, token file denied to Read and `cat`, session-written deciding mod refused, card Deny after terminal Yes. Also three steps for Done when 1, 6 and 8: a timed card with a cold helper (within 2 seconds); Do Not Disturb on with a case opening (no banner, [EV-N5]); T1 again with an installed allow-all mod (a dangerous call is still held). The same run checks: Esc during a hold gives `status` `idle` with no `Stop`; the guard's `tool_use_id` equals the `PreToolUse` one; and the two docs-only claims: `updatedPermissions` destination `session` and `disableAllHooks: false` outranking project settings.
- **Contract run, extra item:** does a `PreToolUse` `allow` skip the auto mode classifier on a retry? If yes, the one-time release for auto-blocks (pick 10) can come back as a backlog item.
- **Adversarial round** for the detector (3.6) is a plan task of its own, after the detector and before the final review.
- **e2e** on the fake CLI: permission card, question card, danger hold with the pointer (Enter and Space do nothing), parked card after restart, inbox order, quit sheet, toast click opens the card.
- Reviews per task as in `CLAUDE.md`; `security-reviewer` on sections 1, 2, 3 and 5.

## Spike tests run for this spec

Details: `docs/spikes/2026-11-30-m2-open-tests.md`.

- **T1. Order against an installed marketplace mod:** the `--plugin-dir` guard runs first (chain `orch-guard@inline, t1-probe@t1-local`, both user tier); with all layers on the guard held the probe call and denied it before the installed mod saw it; with only the check layer the guard turned the installed mod's `allow` into a deny. Installed plugin id form: `<plugin>@<marketplace>`. Observed on 2.1.332 (4 runs, `-p` and `--bg`). The test mod was installed by the lead with the user's OK and removed afterwards; user settings were compared with a backup and are unchanged.
- **T2. `--plugin-dir` reload on file change:** yes by default in interactive and `--bg` sessions (within about a second, up to about 30 s when idle; a `plugin.json` change alone also reloads; deleting the folder unloads the hooks). `-p` does not reload unless `=1`. `CLAUDE_CODE_PLUGIN_DIR_WATCH=0` in the `env` key of `--settings` keeps the copy loaded at start. Observed on 2.1.332 (runs i1b, b0, p1, p2, i2, b1). Not covered by `=0` (inferred): `--resume`, a restart, `/reload-plugins`. Consequence: 2.3, 2.5, 5.2.
- **T3. `--bg` with the bypass lock after the disclaimer was accepted:** not run. Accepting the bypass disclaimer switches off a Claude Code safety prompt, and only the user may do that; the user has not accepted it on this machine. The lock stays in every session (2.5) on the documentation [EV-I16]. The check moves to the real-CLI contract run (Testing), on a machine where the user has accepted the disclaimer themselves; if the lock does not hold for `--bg` there, Orchtopus refuses to start a session whose user settings allow bypass.

## Deviations from user decisions

- **Pick 10 (auto mode block):** lead decision, confirmed by the parent lead 2026-11-30; the user confirms it at spec approval. "Allow once" sends the message that names the command and the risk, but creates no one-time release. Reason: nothing can enforce a one-run limit, because the auto mode classifier decides every retry again [EV-I10]. The contract run checks whether a `PreToolUse` `allow` skips the classifier; if it does, the release can come back (backlog).

## Calls made by the lead

All lead decisions are marked in the text. The ones the user is most likely to want to check:

1. Two API capabilities: hooks and the guard can only ask and report; only the UI decides (1.2).
2. A release is used once and expires after 5 minutes or a restart (1.4).
3. Hold and park: hook timeout 600 s, park 30 s before it; the guard parks at the same time although it could hold longer, so behaviour is the same with and without the guard (2.2).
4. The guard refuses every deciding mod that was not on the pre-start list, including mods written during a session (2.3).
5. Sessions run with `--debug-file` so the app can check the mod order; the log lives in `<state>\secret\debug\` (local, never synced) and is deleted when the session is removed (2.4).
6. Project `.claude/settings*.json` edits are held, user settings and Orchtopus files are denied (2.5, 5.2).
7. New hold rules `self-config` and `secret-read` (3.2).
8. Toasts only when no Orchtopus window has focus; only the private content level in M2 (4.5).
9. A typed question at turn end becomes a card with "Open terminal" (4.1).
10. Auto-selection never resumes a stopped session; a Resume button does (5.5).
11. After a crash before the session start finished, the first prompt is not resent; the user is told (5.4).
12. Claude Code 2.1.332 is the minimum for M2 sessions; older versions are refused with a plain reason and the update command (Constraints, 2.1). Lead decision, confirmed by the parent lead 2026-11-30; the user confirms it at spec approval.
13. No release for auto mode blocks; "Allow once" on a block sends only the PTY message, and a command the detector holds becomes a danger card (1.4, 1.5, 4.1). Lead decision, confirmed by the parent lead 2026-11-30; the user confirms it at spec approval.
14. One case-state transition table; a gone asker parks a danger case; `expired` is a release state; a restart expires an unused allow and the card offers a new hold (1.1, 1.4).
15. Reconnect rule: an asker without a case parks at once; one with an open case keeps polling and re-sends its request (2.2).
16. Check order (hard block, release, parked or denied retry, join); a retry after Deny is denied until the user's next own turn (2.2).
17. The guard asks the app's warm detector for the verdict and runs the helper through `$.process.run` only for the hello check (once per session, cached, again when `api.json` changes or a request fails), to verify a release on a hold, or to classify with the app down; fallback `@noble/ed25519` in the guard (2.3, 3.1, 5.1).
18. One hook token per session; the app accepts events only for the token's own session (1.2, 5.1).
19. One deny-rule table (2.5) and one git runner spec (5.3).
20. Data folder and state folder are defined apart: `bin`, `mods`, `secret` and `api.json` live in the local state folder, and the data folder keeps only shareable content. Debug logs are an allowed hit in the secret sweep (Constraints, 2.4, 5.6).
21. A check on a release claimed by the guard passes for the same `tool_use_id`; fallback: valid for 10 s for the same input if the ids differ (1.4, 2.3, 2.8).
22. PTY turns are typed only at `idle` with no waiting dialog and a 5 s typing pause; delivery is confirmed by the prompt hash, and the release clock starts then (1.5).
23. A re-sent request restores the card text only when its hash matches; a posted `PostToolUse` of an unreleased danger call raises `integrity.changed`, it does not park (1.1, 2.2, 4.2).

## Left to the builder

- Route names, payload shapes and the event stream format, documented in code and covered by tests (as in M1).
- The mods API details the guard needs (file reads; `$.process.run` within the 10 s execution limit for `classify` and `verify`): check in plan Task 1; the fallback is named in 2.3.
- Exact card texts within the given meaning; the `ui-reviewer` and the unslop checklist judge them.
- How the inbox view is reached by key (keymap file).
- Whether a Team or Enterprise login can be read (2.4); if not, the managed-settings check alone triggers fallback C and the gap is listed.

## Open points for later milestones

- M3: the rest of the hard-block list (`gh api`, `curl` to providers, push options, `eval`/`iex` variants beyond the M2 parser), Ask the advisor, the Stop hook check.
- Notification content levels beyond private, other channels (pad, watch).
- Shell-init allow list growth from logged `unreadable-command` counts.
- The review group "Worktree and UX" (backlog).
- WSL2 sandbox as the real isolation (backlog, [EV-I1]).
- `SO_EXCLUSIVEADDRUSE` native code if the test shows Node does not set it.
