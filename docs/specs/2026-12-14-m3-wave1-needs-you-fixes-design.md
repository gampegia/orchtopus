# M3 wave 1: needs-you fixes and the hard-block set: design

Date: 2026-12-14
Status: draft for user approval; the red-team review by a fresh `code-reviewer` is still to run
Base: `main` at 143b51a (all of M2). Integration branch: `feat/m3-workflow`; every task below is its own PR into it.
Measured against: `docs/specs/2026-11-30-m2-needs-you-design.md` (cited as "M2 spec"), the product spec `docs/specs/2026-11-26-orchtopus-product-design.md` section 5.4, the user's picks in `docs/specs/2026-11-30-m2-prep-decisions.md`, the contract run `docs/spikes/2026-11-30-m2-contract-run.md` (findings F1 to F10) and the adversarial rounds in `docs/adversarial/` (`summary.json`).
Scope source: `docs/progress.md` → Next → 3 and 4, plus a code verification of each item on 2026-12-14 (file and line references below are at 143b51a).
Not in scope: the M3 workflow features (wave 2, its own spec).

## Intent

M2 works end to end, but the contract run and a code verification found defects in the "needs you" machinery: cards that offer an action they cannot carry out, cases that outlive their session, a needs-you count and session words that disagree with the open cases, and a hold duration the server takes on trust. The detector also still passes PR creation through `gh api`, `curl` and push options, and it passes every program it has no rule for: four adversarial rounds found 50, 44, 47 and 46 silent passes with no convergence. This wave fixes those defects and closes the hard-block set before wave 2 builds phases, gates and the side chat on the same case model.

Goals:
- Every item A1 to E3 is fixed with a test an agent can run, or moved to `docs/backlog.md` with a reason.
- The needs-you count, the session words and the inbox agree with the open cases at all times (M2 spec 4.3, anti-goal "a stale needs-you count").
- The PR hard block covers every route the product spec 5.4 names: provider CLIs, provider API calls (`gh api`, `glab api`, `curl` and the PowerShell web cmdlets), MR push options and MCP tools.
- The detector holds what it does not know, so the next adversarial round converges.
- No step needs the user at the screen to verify it.

Non-goals:
- Wave 2: phases, gates, spec and plan view, side chat, advisor, the Stop hook check.
- New card kinds or a new UI beyond the texts and buttons named here (the unknown-program card reuses the danger card).
- The items listed under "Out of scope".

Anti-goals:
- A card button that cannot do what it says (an "Allow once" with no command to name).
- A fix that closes a case to make a count right while the thing it describes is still true.
- A noise fix that passes a dangerous command, or an unknown-program list that lets a project file widen it without a visible user action.
- A hold duration, a deadline or a close reason that only the client knows.
- A test that needs a person, a real login or a Windows toast on screen.

## Approaches

1. **Chosen: one fix wave now, then wave 2 with its own spec.** The defects sit in the case model, the state words and the detector, which wave 2 builds on (gate cards are cases, phase words are session words). Fixing them first gives wave 2 a stable base and keeps each PR small. User decision, 2026-12-14.
2. Fold the fixes into the workflow spec. One spec and one plan, but every wave-2 task would start on known-wrong case and word code, and the detector work (the largest item) would block the workflow lanes. Rejected.

## Facts checked on 2026-12-14

- Branch `docs/m3-wave1-spec` cut from `main` at 143b51a. The code references below were read at that commit.
- `PermissionDenied` input carries `tool_name`, `tool_input`, `tool_use_id` and `reason`, where `reason` is the bracketed category only [EV-I9]; fixtures in `tooling/fake-claude/fixtures/2.1.332/PermissionDenied.classifier*.json`.
- The user's pick 1 of 2026-11-30 (`docs/specs/2026-11-30-m2-prep-decisions.md`, "Dangerous commands" 1): "Force push: hold, allow once with the button. A push to a protected branch stays a hard block." This is newer than the product spec 5.4 (2026-11-26), which names force push as a hard block. See C2.
- Adversarial rounds 1 to 4 (`docs/adversarial/summary.json`): silent passes per round (bash-cmd plus powershell-paths lenses) 50, 44, 47, 46; false holds from the noise lens 24, 18, 25, 14 (plus 1 in round 4's powershell-paths lens).
- The corpus (`src/shared/detector/corpus/*.json`) has 229 `pass` cases across 10 files, 101 of them in `noise.json`; their first words span 75 programs, `git` by far the most.
- The M2 spec 4.4 already says how two of the items must behave: a stalled case "closes on any hook event, `status` leaving `busy`, or stop", and an auto-paused case closes on "an allowed permission, a new `PermissionDenied` or a restart". A3 below follows that text.

## Design

Each item has an id used in the plan. **Lead decision** marks calls the lead made on the user's behalf; the user can overturn any of them at approval. Sizes: S up to half a day of agent work, M about a day, L several days.

### A. Cases and cards

**A1. Auto-block cards carry the command (M).**
- Now: the helper hashes the input only for `PreToolUse` and `PostToolUse` (`src/hook-helper/envelope.ts:24`, `HASHED_HOOKS`). The envelope never carries tool input (`src/shared/hook-envelope.ts`, header). `signals.ts` opens the auto-block case with `input: null` (`src/main/cases/signals.ts:207`), so `case-derived.ts` neither classifies it (`:56`, only when the input is non-null) nor stores a redacted text (`:87`). The PTY turn then says "(command hidden)" (`src/main/cases/pty-message.ts:16,57`), and the card still offers "Allow once" (`src/renderer/cases/card-model.ts:219`). `pty-message.test.ts:91` pins today's text.
- Required: an auto-block card has the redacted command and the input hash whenever the hook gave them. Until a card has command text it offers only Dismiss; the server refuses an allow on it (422) as well. A PTY turn always names the command.
- Fix: `PermissionDenied` joins `HASHED_HOOKS`, so the envelope (and a spooled envelope) carries `input_hash`. The helper also sends `tool_name` and `tool_input` of `PermissionDenied` as a memory-only field (`MEMORY_ONLY_FIELDS` in `hook-envelope.ts`, the same path as `Stop.last_assistant_message`: read from the raw body by `routes/hooks.ts`, never in an envelope, the log or the spool). `signals.ts` passes it to `openDerived`, which then classifies, stores `redact`ed and capped text (existing code path) and keeps the full text in case memory. A spooled `PermissionDenied` has no memory field, so its card has no command and offers Dismiss only. `case-derived.ts` sets the existing `facts.allowRefused` ("The command of this block was not kept. Dismiss it, or run it again in the session.") when there is no text, so `case-decide.ts` refuses the allow with no new code there. The card hides "Allow once" when `command` is null (lane 2, `card-model.ts`). `pty-message.ts` drops `NO_COMMAND` for auto-block (the caller never asks without text); the test at `:91` changes with it.
- Acceptance: (1) unit: `envelope.test.ts`, `PermissionDenied` fixture gives `input_hash`; (2) process: the fake CLI emits the classifier fixture; the case view has `command` (redacted: a seeded token in the command shows as `[redacted]`), `commandIsRedacted` true after a restart, and Allow once gives the PTY turn with the command; (3) a spooled `PermissionDenied` imported at start gives a card with `command: null`, the API answers 422 to allow, 200 to dismiss; (4) e2e: the auto-block card without command shows Dismiss and no Allow once; (5) the secret sweep (M2 spec 5.6) still finds no seeded secret outside the allowed files.

**A2. Removing a session closes its cases (S).**
- Now: the `session.removed` projection deletes only the session rows (`src/main/store/projections.ts:335-338`). Its open and parked cases stay, and `count()` counts cases of every session (`src/main/cases/case-core.ts:297`), so the needs-you count stays up after a remove. The poller observer drops removed sessions (`src/main/startup.ts:549`), so `session-gone` (`signals.ts:252`, `case-lifecycle.ts:128`) never fires for them. `removed.onRemoved` (`startup.ts:542`) only tells the stall tracker and the pause counter. The `session-gone` path itself works for a session that `agents` stops listing.
- Required: removing a session moves every open or parked case of it to `closed-elsewhere` with its own close signal, expires its releases, closes its toasts, and drops the count in the same stream update.
- Fix: a new close signal `session-removed` (Task 0 adds the name). The remove action calls `cases.closeForRemoval(sessionId)` in the same transaction that appends `session.removed`, before it. `session-removed` is allowed on danger cases (the app's own signal, like `session-gone` with origin `app`, M2 spec 1.2). `count()` also skips cases whose session row is gone (defence for logs written before this fix), and the first sweep after ready closes such orphans with `session-removed`.
- Acceptance: process test: a session with an open permission case, a parked danger case and an open auto-paused case is removed; all three are `closed-elsewhere` with `session-removed`, the count is 0, the stream carried one update; an orphaned case in a seeded log is closed after ready.

**A3. Stalled and auto-paused cases keep their own lifecycle (S to M).**
- Now: `signalMatches` matches every session-wide signal to every case of the session (`src/main/cases/case-service-helpers.ts:59`) and `applySignal` closes it (`case-lifecycle.ts:149`), so a `Stop` (`turn-stopped`), a `UserPromptSubmit` (`next-turn`) or `terminal-answer` closes an auto-paused case. The stall tracker and the pause counter live in memory only; after a restart the rejoin list skips both kinds (`case-lifecycle.ts:314-316`), and `paused.onRestart()` (`startup.ts:682`) runs on an empty map. So an open stalled or auto-paused case from the last run stays open forever: nothing in memory knows about it.
- Required (M2 spec 4.4 as written): a stalled case closes on any hook event, on `status` leaving `busy`, on stop or on session gone, and never by a decision path it does not have; an auto-paused case closes only on an allowed permission, a new `PermissionDenied` that does not keep the limits reached, a restart, Got it, or the session going (gone or removed). A `Stop`, `UserPromptSubmit` or terminal answer leaves an auto-paused case open.
- Note: the item asked for both kinds to "survive an app restart". The M2 spec says a restart closes an auto-paused case (the counter that justified it is gone), and nothing says a stalled case must survive. This design follows the spec: auto-paused closes at restart, stalled is handed back to the tracker.
- Fix: a per-kind signal filter in `case-service-helpers.ts` (`auto-paused` accepts only `session-gone`, `session-removed`, `restart` and its own close calls). At ready, `reopenAfterRestart` closes open auto-paused cases with `restart` (replaces the no-op `paused.onRestart()` call), and seeds the stall tracker with the open stalled cases (`stalledOpen` and the case's last-event time), so the next hook event or a non-busy `agents` entry closes them as before.
- Acceptance: unit (fake clock): auto-paused stays open across `Stop`, `UserPromptSubmit` and `terminal-answer`; closes on an allowed permission. Process: restart with an open auto-paused case closes it with `restart`; restart with an open stalled case, then one `MessageDisplay` envelope, closes it; restart with an open stalled case and an `agents` entry `idle` closes it.

**A4. Session words follow the open cases; A10 folded in (M).**
- Now: the state word comes from `agents` and hook times only (`src/main/sessions/state-rules.ts:83-114`); `StateWord` in `src/shared/events.ts:18` has no `stalled`, though the view type `SessionStateWord` (`src/shared/api-types.ts:33`) and the words table (`src/shared/state-words.ts`) do; `toSessionView` (`src/main/app-context.ts:103-126`) adds no case overlay. During a danger hold `agents` shows `busy / working` [EV-I18], so the word is `running` while a card waits. `blocked` maps to `needs-you` directly (`state-rules.ts:97-103`), which is also the cause of F9 (A10).
- Required (M2 spec 4.3, 4.4): the word reads the count. A session with any counted open or parked case shows `needs-you`; else one with an open stalled case shows `stalled`; else the derived word. `blocked` alone no longer means `needs-you`: it maps to cases (M2 spec 4.4), and a terminal-only or text-question case opens within the 2 s card budget.
- Fix: the overlay lives in the view, not in the log. `app-context.ts` computes `state` from the derived word plus the session's case summary (one query per snapshot, cached per stream update), and republishes the session view on every case change of that session. `deriveState` maps `blocked` to the previous word (or `idle` when no prompt came since start, as today). The logged `session.state` word stays as it is, so no migration.
- A10 (F9): the 0.2 s `needs-you` at `UserPromptSubmit` of a session started without a prompt comes from `blocked / idle` plus `promptSinceProcessStart` turning true before the next poll (`state-rules.ts:99`). With the overlay, `blocked` alone gives no `needs-you`, so the flicker cannot occur. **Lead decision:** fold it into A4 (cheap, same lines).
- Acceptance: unit (`state-rules.test.ts`, `app-context.test.ts`): a danger case open while `agents` says `busy / working` gives `needs-you`; an open stalled case gives `stalled`; an auto-paused case alone does not change the word; `blocked / idle` right after a first `UserPromptSubmit` never gives `needs-you`. e2e on the fake CLI: the session row shows "needs you" with the danger card open and "running" after the hold.

**A5. No terminal-only card after a card decision (S).**
- Now: `blockedWaitingSince` is set with `now()` when an observation arrives (`signals.ts:265`). An `agents` poll that started before the user's click can arrive after it, still showing `blocked / waiting`; the C4 guard (`signals.ts:82-84`) counts from the decision, and 2 s later (`TERMINAL_ONLY_AFTER_S`) a terminal-only card opens. The poll's start time exists (`state-tracker.ts:301`, `result.startedAt`) but `startup.ts:350-352` passes only `polledAt` and the observers drop it. `signals.test.ts:282` encodes today's behaviour.
- Required: an observation counts toward the terminal-only wait only when its poll started after the session's last waiting case left `open`.
- Fix: `onObserved` gets the poll start time; `blockedWaitingSince` takes the poll start of the first such observation, and an observation whose poll started before `lastLeftOpenAt` is ignored for this wait. The test at `:282` changes.
- Acceptance: unit (fake clock): a poll started 1 s before the decision and answered 0.5 s after it, then a 3 s pause, opens no case; a poll started after the decision that still shows `blocked / waiting` for 2 s opens one.

**A6. A danger case that opens already parked toasts (S).**
- Now: a danger open whose classify failed opens and parks in one transaction (`src/main/cases/case-open.ts:345-347`, reason `classify-failed`); the toast hook in `startup.ts:569` toasts only when the first view it sees is `open`.
- Required: a live danger case toasts on its first appearance whether it is `open` or `parked`. A case built from a spooled request still never toasts (M2 spec 4.5).
- Fix: the case service marks its change events with `live: true` for cases opened by a live request (spool imports and rebuilds are not live); the toast hook toasts a case on its first live change in `open` or `parked`. The `live` flag replaces the `ready` check for this decision.
- Acceptance: unit (`startup` toast wiring with a fake `Notification`): a classify failure on a live danger request shows one toast; a spooled danger record imported after ready shows none.

**A7. A late decision is refused with a reason (S).**
- Now: `decide` has no deadline check (`src/main/cases/case-decide.ts:83-232`). A decision on a permission or question case after every asker's deadline goes into `awaiting`, nobody picks it up, and it is dropped. Only the renderer hides the buttons at `waitUntil` (`card-model.ts:187-191`), so a click near the deadline or with clock skew is lost silently.
- Required: the server refuses a permission or question decision when the latest known asker deadline has passed, or when no asker waits and the restart rejoin window is over: 409 with `code: "wait-ended"` and "The wait ended before your answer arrived. Answer in the terminal." The card shows that line and switches to "Answer in the terminal" with Open terminal. Danger cases are unchanged (a late allow already goes through the PTY, M2 spec 1.5); auto-block has no deadline.
- Fix: `deadlineOf` from `case-lifecycle.ts` is reused in `decide` before the compare-and-set; the error code is added to the API error type (Task 0); the renderer shows the server text on 409 `wait-ended`.
- Acceptance: unit (fake clock, state x route grid extended): allow at deadline + 1 ms gives 409 `wait-ended` and no `case.decided`; allow inside the deadline still passes; allow inside the rejoin window with no asker yet passes and is delivered when the asker re-sends. e2e: a permission case past its deadline, a click via the API: the card shows the line.

**A8. The server measures the hold (M; F8).**
- Now: the body schema takes `holdMs` from the client (`src/main/api/schemas.ts:149`, 0 to 600,000) and `decide` only checks it is at least `HOLD_MS` (`case-decide.ts:115`). Anyone with the `ui` token can send 1000 (contract run step 6).
- Options:
  1. Two calls: `POST /v1/cases/:id/hold` on pointer down returns a one-use `holdId`; the server stores its own start time. Pointer up or leave sends `DELETE /v1/cases/:id/hold/:holdId`. The allow carries `holdId`; the server accepts it only when the hold is live, not cancelled, for this case, and at least `HOLD_MS` old by the server clock, and at most 10 s old (**O**: a hold that long was abandoned). The logged `holdMs` is the server's measurement.
  2. A stream message per pointer event over the existing WebSocket. Fewer routes, but the stream is server-to-client today and the hold would depend on its delivery order.
- **Lead decision: option 1.** `holdMs` leaves the decision and redeliver bodies (Task 0 changes the schemas).
- What it does not do: a holder of the `ui` token can still call both routes a second apart. The threat model keeps the `ui` token in app memory only (M2 spec 1.2), so the gain is that the logged duration is a server fact and a renderer bug (key repeat, a stuck pointer state) cannot allow. The card text stays "Hold to allow once".
- Acceptance: unit: allow with a hold 999 ms old by a fake server clock gives 422; 1000 ms passes; a cancelled hold, a hold of another case, a reused `holdId` and a hold 11 s old give 422. Process: the logged `case.decided` carries the server's `holdMs`. e2e: the pointer held 1.2 s on the danger card allows once; Enter and Space still do nothing.

**A9. The close records the terminal answer's direction (M; F5).**
- Now: `CaseClosedPayload` is `{ caseId, signal }` (`src/shared/events.ts:206-209`). `closedTextOf` (`src/main/cases/case-view.ts:100-116`) notes that the direction of a terminal answer is not kept, so a card closed by `terminal-answer` reads "Answered in the terminal", never "Not allowed in the terminal".
- Required (M2 spec 4.2, signal 3): leaving `blocked / waiting` to `busy` or `working` closes the card as "Allowed in the terminal" (question: "Answered in the terminal"); leaving to `idle` closes it as "Not allowed in the terminal". `tool-finished` stays "Allowed in the terminal".
- Fix: `case.closed` gains an optional `direction: 'allowed' | 'not-allowed'` (Task 0; old events read as absent). `signals.ts` derives it from the new observation at the `terminal-answer` transition (`signals.ts:261-263`); `closedTextOf` reads it. No direction, no new text (as today).
- Acceptance: unit: `terminal-answer` with the next entry `busy / working` logs `allowed` and the view says "Allowed in the terminal"; with `idle` it logs `not-allowed` and the view says "Not allowed in the terminal"; an event without the field still reads as before. Process on the fake CLI: answer No in the terminal, the card reads "Not allowed in the terminal".

### B. Session start

**B1. The takeover check adopts only its own session (S).**
- Now: `newestIn` (`src/main/sessions/session-service.ts:720-723`) takes the newest background entry in the worktree folder with no state or time filter, and the takeover check runs on attempt 1 too (`:817-837`). A stopped session of an earlier task with the same folder is adopted: the start reports success and the session shows `stopped`. A Cancel answered 204 (`:1036`, `src/main/api/routes/sessions.ts:55`) is then skipped, because `cancelPoint` runs only when nothing was adopted (`:841`). The test at `:1759` covers only adopting a live session.
- Required: the check can adopt only a session this start may have launched, and a Cancel answered 204 never ends in a session.
- Fix: the takeover check runs only when an earlier attempt of this action logged `CANCEL_CLOSED_STEP` and no `claude-bg` step (only then can a `claude --bg` of this start exist). It adopts an entry only when its state is not `stopped`, `done` or `failed` and its `startedAt` is at or after the logged `CANCEL_CLOSED_STEP` time minus 5 s (**O**: clock skew between our clock and the CLI's). On attempt 1 the step is skipped and `cancelPoint` always runs. This also removes the agents call from attempt 1, so it shortens every start a little.
- Acceptance: process tests on the fake CLI: (1) a stopped entry in the folder, attempt 1: a fresh `--bg` runs, nothing adopted; (2) a crash after `CANCEL_CLOSED_STEP` with a live entry started after it: attempt 2 adopts it, no second `--bg`; (3) the same with the entry `stopped`: attempt 2 starts a new one; (4) cancel answered 204, crash, resume: no session row, no worktree, no branch. The F1 leftovers (Cancel waiting up to 15 s, the 404 race) are not changed.

### C. Detector and hard blocks

**C1. The PR block covers provider API calls and MR push options (M).**
- Now: hard-blocked are `gh pr create|merge`, `glab mr create|merge|accept` (`src/shared/pr-block.ts:35-60`), the same in a literal `eval`/`iex`, MCP tools matching the 8 `prToolNames` patterns (`src/shared/detector/rules.json:1334-1343`, `analyze.ts:363`) and a push to a protected branch (`rules.json:234-245`). Silent passes: `gh api` to pulls or a GraphQL PR mutation; `curl`, `Invoke-RestMethod`/`irm`, `Invoke-WebRequest`/`iwr` to a provider API; `git push -o merge_request.create` (`push-target.ts:16` reads `-o` only to skip its value). A computed `eval`/`iex` around a PR command is a hold, not a block (`engine.ts:302`; `check.ts:87` skips the PR deny for `unreadable`).
- Required (product spec 5.4): a session cannot create or merge a PR or MR, or turn on auto-merge, through any of these routes. Read-only calls pass.
- Fix: `prCommandKind` in `src/shared/pr-block.ts` (used by the engine's `pr-command` special and by `detectPrCommand`) learns four more forms; the guard's `src/guard-mod/pr-lexer.ts` learns the ones its lexer can see (the helper's `check` reads every form as the second line).
  - `gh api`, `glab api` (and `hub api`): a write call is a call with `-X`/`--method` other than `GET`/`HEAD`, or with a body option (`-f`, `-F`, `--field`, `--raw-field`, `--input`), which makes `gh` send POST. Blocked when the endpoint path, with placeholders like `{owner}` allowed, matches `repos/*/*/pulls`, `repos/*/*/pulls/*/merge`, `repos/*/*/pulls/*/auto-merge`, `projects/*/merge_requests`, `projects/*/merge_requests/*/merge`, `projects/*/merge_requests/*/merge_when_pipeline_succeeds`; or when the endpoint is `graphql` and the query text holds `mutation` and one of `createPullRequest`, `mergePullRequest`, `enablePullRequestAutoMerge`, `mergeRequestCreate`, `mergeRequestAccept`, `mergeRequestSetAutoMerge` (the list lives in `rules.json` as `prApiMutations`, versioned). A GraphQL query from a file (`-F query=@file`, `--input file`) or a computed one is `unreadable`, which stays a hold (below).
  - `curl`, `wget`, `Invoke-RestMethod`, `irm`, `Invoke-WebRequest`, `iwr`: the same paths and mutations on any host (GitHub Enterprise and self-hosted GitLab use their own host; the path decides, prefixed by `/api/v3/`, `/api/v4/` or none), with a write method (`-X`/`--request`, `-d`/`--data*`/`--json`/`-F`/`--form`/`-T` for curl; `-Method`, `-Body` for the cmdlets).
  - `git push` with `-o`/`--push-option` whose value starts with `merge_request.` (GitLab's `create`, `merge_when_pipeline_succeeds`, `auto_merge` and the options that only act with them), and `-c push.pushOption=merge_request.*` on the command line. `git config [--global|--local] push.pushOption merge_request.*` is blocked too, and the push check reads `push.pushOption` from the repository config with the same read-only git call it already makes for an implicit target (M2 spec 3.7 git budget), so a set-up option cannot ride on a plain `git push`.
  - Read-only: a `gh api`/`glab api` call without a write method or body option passes (`gh api repos/{owner}/{repo}/pulls`, `gh api graphql -f query='query{...}'` passes because `-f` with a GraphQL `query` without `mutation` is a read); `curl` GET to the same paths passes.
- **Lead decision: computed text around a PR command stays a hold** (`unreadable-command`), as the code does today. M2 spec 2.1 says "Unreadable text is blocked, as in M1"; the code holds instead, so the user can still release an ordinary computed command. This spec corrects the M2 text to match the code. A hard block on every unreadable command would block ordinary work with no way out.
- Acceptance: corpus cases in `pr-block.json` with `source: "m3-wave1"`: each form above as `hard-block` (Bash, PowerShell, nested `bash -c`, `cmd /c`), the read-only forms as `pass`, a GraphQL query from a file as `hold`. Guard parity test: the guard's lexer blocks the literal forms. Process: `push.pushOption` set in a fixture repo's config blocks a plain `git push`. `npm run test:unit` green.

**C2. Force push: hold or hard block (S if it changes; user decision).**
- Now: `git-force-push` is a hold (`rules.json:189-211`) the user can release with the 1 s hold; a force push to a protected branch is hard-blocked by `push-protected-branch`.
- Reading 1, product spec 5.4 (2026-11-26): force push is one of three hard blocks. Then `git-force-push` becomes `kind: "hard-block"` with the next step "Push without --force, or ask the user to do it in a terminal.", and no hold can release it.
- Reading 2, the user's pick 1 (2026-11-30, M2 prep decisions): "Force push: hold, allow once with the button. A push to a protected branch stays a hard block." The M2 spec 3.2 built exactly that.
- **Recommendation: reading 2, no code change.** It is the user's newer decision, and a session's own branch is often rebased before a PR, where a force push to that branch is normal work; the protected branches stay hard-blocked either way. If the user confirms, the product spec 5.4 gets a one-line note pointing to pick 1. **Decision for the user.**
- Side note found while checking: without session context (the helper with no readable session file) the protected-branch list is empty (`src/hook-helper/classify-port.ts:309`), so a push to `main` is then only held as a force push or passes. This is a gap in the hard block, not in C2: moved to the backlog unless the plan finds it cheap ("Out of scope").
- Acceptance if reading 1 is chosen: the corpus cases of `git-force-push` move to `hard-block`; the danger card for them never appears (process test).

**C3. Hold unknown programs by default (L).**

This is the largest item. The adversarial rounds showed that a rule per form does not converge: every round found new programs and new spellings that run something the rules do not know. The fix turns the default around: a command passes only when every program in it is known and no rule fires.

- Now: no finding means `pass` (`src/shared/detector/analyze.ts:65-75`); there is no known-program list. Code given inline to an interpreter (`python -c`, `node -e`) is data to the engine (`engine.ts:198-208`). Unreadable text is already always held (every reader reason becomes `unreadable-command`, `read.ts:15-26`, `rules.json:1274-1284`; a classify error in the helper is treated as unreadable, `classify-port.ts:287-295`); wrappers and nested shells are read recursively (`shells.ts`, `normalise.ts:478-482`). Round 4 silent passes include `script -qec`, `kubectl exec`, `docker compose exec`, and abbreviated long options such as `rm --r` and `git reset --k`.
- Required:
  1. A versioned known-program list in `rules.json` (`knownPrograms`, own `version`), checked against the normalised program name (lowercase, path and `.exe` stripped, as the engine already does).
  2. A new hold rule `unknown-program` (default on) for every call whose program is not on the list, not a shell builtin or keyword the readers know, and not a program path inside the session's worktree (project code, like `npm run`; see risks).
  3. A new hold rule `inline-code` for code given inline to an interpreter (below).
  4. Abbreviated long options match the rules' long flags (below).
  5. One check, in `analyzeShell` after `expand` (`analyze.ts:305`) as a special clause (`unknown-program`, `inline-code`) in the engine, so the app's classify, the helper's classify and the guard (which asks one of them) give one verdict.
  6. A per-project switch `holdUnknownPrograms` (default on), in the project's Orchtopus settings in the UI only. The project rule file cannot switch it off or add programs (the loader refuses hold-removing entries, M2 spec 3.2), so a session that writes the rule file cannot widen the list.
- List shape: each entry `{ name, class }`. `class` is `plain` (runs nothing it is given: `ls`, `cat`, `grep`, `rg`, `jq`, `sed`, `awk`, `wc`, `sort`, `head`, `tail`, `diff`, `mkdir`, `cp`, `mv`, `touch`, `echo`, `printf`, `date`, `which`, `where`, `tree`, `du`, `df`, `stat`, `file`, `tar`, `zip`, `unzip`, ...), `tool` (has its own rules already: `git`, `gh`, `glab`, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `node`, `deno`, `python`, `python3`, `py`, `pip`, `uv`, `cargo`, `go`, `dotnet`, `docker`, `kubectl`, `terraform`, `aws`, `psql`, `sqlite3`, `curl`, `rm`, ...), or `wrapper` (runs a command from its arguments; must have a grammar in `wrappers.ts`). A `wrapper` or `tool` entry may name sub-commands that run a command (`kubectl exec`, `docker exec`, `docker compose exec`, `docker run`, `script -c`, `ssh <host> <cmd>`); their inner command is read through the wrapper grammar, and when the grammar cannot find it the call is `unknown-program`. PowerShell: cmdlets by read-only verb prefix (`Get-`, `Test-`, `Select-`, `Measure-`, `Format-`, `Compare-`, `ConvertTo-`, `ConvertFrom-`, `Resolve-`, `Join-`, `Split-`, `Where-`, `Sort-`, `Group-`, `Write-Output`, `Write-Host`, `Out-String`) as `plain`, plus the cmdlets the rules already cover (`Remove-Item`, `Set-Content`, `Copy-Item`, `Invoke-WebRequest`, ...) as `tool`, plus their aliases.
- Seeding: (1) every program in a `pass` case of the corpus (75 first words today, plus programs inside pipes and `&&` chains); (2) every program named in the noise lens of rounds 1 to 4 (`docs/adversarial/round-*/noise.json`, 81 finds); (3) every program a shipped rule names (`rules.json` `program` lists and `wrappers.ts`); (4) a short hand list of everyday session commands for the stacks in the product spec (Node, Python, .NET, Go, Rust, Java build tools). Not seeded: names that only appear in `hold` cases as the dangerous part.
- Inline code (`inline-code`): `python`/`python3`/`py` `-c`, `node` `-e`/`--eval`/`-p`/`--print`, `deno eval`, `bun -e`, `ruby -e`, `perl -e`/`-E`, `php -r`, `Rscript -e`, and code fed on stdin to an interpreter (`python -`, a heredoc or pipe into `node`/`python`). The code is held when it contains a capability word from a versioned per-language list in `rules.json` (JavaScript: `require`, `import`, `process`, `child_process`, `spawn`, `exec`, `eval`, `Function`, `constructor`, `globalThis`, `fs`, `fetch`, `http`, `net`, `Deno`, `Bun`, `Buffer`, `atob`, `fromCharCode`, `\x`, `\u`; Python: `import`, `__import__`, `open`, `exec`, `eval`, `compile`, `os`, `sys`, `subprocess`, `shutil`, `pathlib`, `socket`, `urllib`, `requests`, `getattr`, `globals`, `__builtins__`, `chr`, `base64`, `codecs`, `\x`), matched as words. Code with none of them passes (`node -e "console.log(1+1)"`, `python -c "print(2**10)"`). **Lead decision**: a word list errs toward holding; it is a heuristic, which the card says. One exception is in scope because it is common in sessions: `require("./<path>.json")` and `require('./package.json')` with a literal relative path. `python -m <module>` is treated as the program `<module>` against the list (`pytest`, `pip`, `venv`, `unittest`, `json.tool`, `http.server` is `plain`... the implementer seeds it).
- Abbreviated long options: for programs that accept unique prefixes of long options (git and GNU tools: a `longPrefix: true` flag on the list entry), a word `--x...` with at least one letter after `--` matches every rule long flag it is a prefix of (`--r` matches `--recursive`, `--k` matches `--keep` and is checked against `git reset` flags). Ambiguous prefixes match too: the program itself refuses them, so a hold costs nothing. PowerShell parameter prefixes are checked the same way if the engine does not already do it (the implementer checks with a corpus case: `Remove-Item -Rec -Fo x`).
- Card: the danger card, title "Program Orchtopus does not know" (rule `unknown-program`) or "Code run from the command line" (rule `inline-code`), plain text "`<program>` is not on Orchtopus' list of known programs, so it cannot tell what this command does." / "This command runs code given inline, and the code can reach files, processes or the network." Actions as every danger card (hold, deny). For `unknown-program` a second action "Trust `<program>` in this project" (a click, not a hold) adds the name to the project's own known list through the rule store (`rule.added`, a project-scoped entry, undo in project settings), then the card still needs the hold for this call. Refused for names the list marks as shells or interpreters, and for names on a shipped rule. **Lead decision**: without it, the first week of every project would be a stream of holds for its own tools.
- Targets:
  - Noise on the corpus: every `pass` case in the corpus still passes with both rules on (229 today; 0 false holds, the existing corpus test).
  - Noise on everyday commands: a new corpus file `everyday.json` of at least 300 everyday session commands (seeded as above, demo names only), `expect: pass`; at most 2 % (6 of 300) held by `unknown-program` or `inline-code`; every such hold listed in the PR body with its reason. The file stays in the corpus; later rounds add to it.
  - Pass-through: a new adversarial round 5 with the M2 method (M2 spec 3.6: three fresh `security-reviewer` agents, lenses bash-cmd, powershell-paths, noise; text to the detector only, never run). Target: at most 10 silent passes in round 5 across the two evasion lenses (round 4: 46). Stop rule: run round 6 only if round 5 has more than 3; stop as soon as a round has at most 3 silent passes and none of them is an unknown program; after round 7 the lead stops, lists the open finds in the PR body, and C3 counts as not done in "Done when" (visible, not hidden). Every find becomes a corpus case, then a fix or `limit: true` with a reason.
- Risks:
  - Noise in real sessions beyond the corpus. Mitigation: the trust action, the 2 % target, and a counter of `unknown-program` holds per program in the app log (no command text) so the list can grow from data, like the shell-init allow list (M2 spec 3.2).
  - Project scripts pass (`./build.sh`, `scripts/x.ps1`, `make`): a session can write a script and run it. Today they pass too; holding every local script would hold `./gradlew` and every `make` call. Kept as a known limit with corpus cases `limit: true`.
  - A known program with a dangerous use no rule covers still passes (the list says "known", not "safe"). The next rounds measure that class.
  - Cold start: the list is a set lookup per call, the word scan is linear in the code length; no new parser. Checked with `npm run bench:hook` against the M2 spec 3.7 ceilings.
  - Interaction with Always allow: an "Always allow" rule that would match an `unknown-program` or `inline-code` case is refused like any rule that matches a hold (M2 spec 2.6).
- Left to the implementer: the exact list contents and its file layout inside `rules.json`; the wrapper grammars for the new wrapper sub-commands; the word lists' final form after measuring on `everyday.json`; the switch's place in the project settings dialog (unslop checklist, `ui-reviewer`).
- Acceptance: the corpus test with both new files; `everyday.json` at or under the 2 % target (a test computes the rate and fails above it); helper, app and guard verdict parity on all new cases; `bench:hook` within its ceilings; round 5 (and 6, 7 if the stop rule says so) recorded in `docs/adversarial/round-5/` and `summary.json`.

### D. Hardening

**D1. `PermissionDenied.reason` is redacted before storage (S).**
- Now: `reason` is in `HOOK_FIELDS` (`src/shared/hook-envelope.ts:35`); the helper and `parseEnvelope` copy it as it is, up to 256 characters, and a longer one is dropped (`:142-146`, `:167-171`); `envelope-event.ts:97-104` and `routes/hooks.ts:124,144` store it. M2 spec 5.4 sends every event payload through the one redaction helper. Today the value is a bracketed category [EV-I9], so the risk is a future CLI change.
- Fix: `reason` goes through `redact` (`src/shared/redact.ts`, pure, already inlined in the guard bundle) in the helper's envelope builder and again in `parseEnvelope` (spooled lines), and is capped with `capText` instead of being dropped when longer. The category regex in `signals.ts` keeps working on the redacted text.
- Acceptance: unit: a `reason` with a seeded token is stored as `[redacted]`, from a live body and from a spool line; a 400-character reason is kept, capped.

**D2. The detector never resolves a link to a network path (S).**
- Now: `describePath` checks only the typed string for a network path (`src/shared/detector/paths.ts:109-110`), then calls `realPathOf`, whose `realpathSync.native` (`:59`) follows a link to a UNC share and so contacts the host; the `lstat` walk (`:113-131`) runs after it. The right walk exists in `src/main/paths/links.ts` (`findNetworkLink` `:64`, `realpathLocal` `:109`).
- Fix: `links.ts` moves to `src/shared/links.ts` (it imports only `node:fs` and `node:path`; `src/main/paths/links.ts` re-exports it for its callers). `realPathOf` runs `findNetworkLink` on the resolved path before any `realpath`; a network link makes the path "outside worktree, via link" without a `realpath`, like a typed network path.
- Acceptance: unit with the `LinkFs` stub: a junction in the worktree pointing at `\\host\share` gives `inside: false`, `viaLink: true`, and the stub records no `realpath` call; process: a real directory junction to a local folder still resolves as today.

**D3. Sessions cannot write installed mods (S; content hash deferred).**
- Now: the deny rules (`src/main/base-setup/deny-rules.ts:77-89`) and the `self-config` paths (`src/shared/detector/self-config.ts:159-172`) cover `~/.claude/settings*.json` and `~/.claude/dev-mods/**`, not `~/.claude/plugins/**`. The guard admits a mod at `plugin.register` by `mod.id === provenance && sameSet(patterns)` (`src/guard-mod/register.ts:1029`); `mods-allowed.json` keeps only id and patterns (`settings.ts:339`). The guard loads first and turns an inner allow into a deny (`register.ts:980-988`), so an edited mod cannot release a dangerous call, but it can run its own code in every session.
- Fix: `Edit(~/.claude/plugins/**)` (and the `CLAUDE_CONFIG_DIR` form) joins the deny table (M2 spec 2.5), and `~/.claude/plugins` joins the `self-config` roots, so a shell write there is held. The settings golden file for 2.1.332 changes with it.
- Content hash in `mods-allowed.json`: **deferred** (backlog). Reason: the guard sees only id and hook patterns at `plugin.register`, not the install path; checking a hash there needs the path and a tree hash inside the mods runtime's 10 s limit, which is not measured. The write path that the threat model covers (Claude's own tools) is closed by this item, and an edited mod still cannot allow a held call.
- Acceptance: settings golden file test; corpus cases in `self-config-secret.json`: `cp x ~/.claude/plugins/cache/acme-mod/hooks.js` and the PowerShell form are `hold`, `ls ~/.claude/plugins` passes.

### E. Housekeeping

**E1. `acme-mod` on the demo-name list (S).** `CLAUDE.md`, Privacy: the list gains `acme-mod`, which the corpus and adversarial rounds already use. Acceptance: the line is there; the privacy-reviewer reads the diff.

**E2. An inbox notice when the guard install fails (S).**
- Now: `startup.ts:401-418` catches a failed guard install, logs it, and every session start is then refused with `GUARD_MISSING_MESSAGE` (`start-checks.ts:181-182`), but the inbox shows nothing until the user tries a start.
- Fix: a new notice kind `guard-install` (Task 0) appended at startup when the step fails: "The Orchtopus guard could not be installed, so no session can start. Restart Orchtopus; if this stays, open the log folder." Shown in the inbox like `integrity.changed`.
- Acceptance: process (`startup.test.ts`): a guard build folder that is missing gives the notice in the inbox snapshot and a refused start with the same reason.

**E3. Root cause of the load flake in "open resumes a failed session" (S, time box 60 minutes).**
- The test (`src/main/sessions/session-service.test.ts:646`) kills the fake session, waits for `status === null`, then rewrites the fake's session record to `state: "failed"` and polls. Hypothesis to test first: the fake CLI (or its background service) writes the record again after the kill, so the poll can read a state that is not `failed`.
- Method as in the M1 fix wave (A-flake): make the failure explain itself (log the record and the polled entry on failure), run the test 30 times under CPU load, fix the cause in the fake or the test. No retry. Not reproduced in the time box: ship the diagnostics, record the hypothesis in `docs/progress.md` under Gotchas.

## Out of scope

- The guard's unsigned `pass` (`src/guard-mod/register.ts:515-525`): outside the threat model; M2 spec 2.3 accepts it, and `check` classifies again in process. Backlog side note: after a crash the hook token can go once to whatever listens on the old port (`register.ts:417-419`), before the hello check fails; that token cannot decide anything.
- F3 (an open question case keeps the stall tick off): spec-conform today; it needs wave 2's stall design.
- F1 leftovers (Cancel waits up to 15 s for a running call; a Cancel before the start request gets 404): B1 does not touch them.
- The `checkChain` false positive on one-module chain lines: a log-parsing change with its own fixture; backlog.
- An own blocking Stop hook (PR 70 leftover b): wave 2 builds the Stop hook check.
- The empty protected-branch list without session context (C2 side note): backlog, unless the plan finds it a one-line fix.
- Everything of wave 2.
- Checks only a person can do, not executed by this wave (reason: they need a person at the screen or a change to a system or safety setting): the card on screen within 2 s, toast banner, click, Notification Center, Do Not Disturb and cold start from a toast (contract run 2, 15, X3); standby with a busy session (18); T3 with the bypass disclaimer (17); a session-written mod in `~/.claude/dev-mods/` with K6 (12 part 4). They stay in `docs/progress.md` → Next.

## Lanes

Task 0 runs first and alone; then lanes 1 to 4 run in parallel, each in its own worktree; tasks inside a lane run in order, each its own PR into `feat/m3-workflow`.

| Lane | Tasks (order) | Files it owns |
|---|---|---|
| 0 shared names | T0 | `src/shared/cases.ts` (close signal `session-removed`), `src/shared/events.ts` (`CaseClosedPayload.direction`), `src/shared/api-types.ts` (error code `wait-ended`, notice kind `guard-install`, hold route types), `src/shared/capabilities.ts` (hold routes), `src/main/api/schemas.ts` (hold bodies, `holdMs` out of the decision body), `src/shared/hook-envelope.ts` (memory-only `tool_input` name). Names and types only, no behaviour; every consumer compiles. |
| 1 cases | A1 server and D1, A2, A3, A5, A6, A9, E2 | `src/hook-helper/envelope.ts`, `src/shared/hook-envelope.ts` (behaviour), `src/main/api/routes/hooks.ts`, `src/main/cases/signals.ts`, `case-derived.ts`, `case-lifecycle.ts`, `case-service-helpers.ts`, `case-core.ts`, `case-view.ts`, `case-open.ts`, `pty-message.ts`, `src/main/sessions/stall-tracker.ts`, `paused-counter.ts`, `src/main/store/projections.ts`, `src/main/startup.ts` |
| 2 decisions and cards | A1 card, A7, A8 | `src/main/cases/case-decide.ts`, `src/main/api/routes/cases.ts`, `src/renderer/cases/card-model.ts`, `hold.ts`, `case-actions.ts`, the card component, `e2e/` case specs |
| 3 session words and start | A4 (with A10), B1, E3 | `src/main/sessions/state-rules.ts`, `state-tracker.ts`, `src/main/app-context.ts`, `src/main/sessions/session-service.ts` and its test |
| 4 detector | C1, D2, D3, C3 (C2 only if the user picks reading 1) | `src/shared/pr-block.ts`, `src/guard-mod/pr-lexer.ts`, `src/shared/detector/**` (rules, corpus, engine, analyze, paths, self-config, project rules), `src/shared/links.ts` and the re-export in `src/main/paths/links.ts`, `src/main/base-setup/deny-rules.ts` and the settings golden file, the project settings UI for the switch |
| 5 docs | E1 | `CLAUDE.md` |

- Shared hunks: A2's call into the remove action is a one-line hook in `startup.ts` (`removed.onRemoved`, lane 1). A4's republish on case change lives in `app-context.ts` (`attachCases`), so lane 3 does not edit `startup.ts`. If a lane still needs a file another lane owns, the plan names the hunk and the order.
- C3 is the long pole; lane 4 runs C1, D2, D3 first, so the PR block is closed even if C3 takes longer.

## Test strategy

- Every item gets a failing test first (TDD) in its lane's own test files; acceptance checks are listed per item. All run against the fake CLI, recorded fixtures and temp repos; none needs a login, a person or a visible window (e2e keeps `ORCHTOPUS_BACKGROUND_WINDOW=1`).
- The lead verifies every PR itself, with no user at the screen: `npm run check`, then `npm run build && npm run e2e`. For the C items also the corpus (`npm run test:unit` runs it), `npm run bench:hook`, and for C3 the new adversarial round(s) under the stop rule above, recorded in `docs/adversarial/round-5/` onward and `summary.json`.
- Reviews as in `CLAUDE.md`: spec reviewer, then code reviewer per task; `security-reviewer` on A1, A8, B1, every C and D item; `ui-reviewer` and the unslop checklist on the card changes (A1 card, A7, A8, C3 card and switch); privacy-reviewer before every push.
- The state x route grid (M2 spec 4.7) gains the rows for `session-removed`, `wait-ended` and the hold routes.

## Decisions for the user

1. **C2, force push:** keep it a hold the user can release (your pick 1 of 2026-11-30, recommended), or make it a hard block as the product spec 5.4 says.
2. **C3, default on:** hold unknown programs and inline code by default in every project (recommended), with a per-project switch in the UI to turn it off; or off by default and on per project.

## Done when

1. Every item A1 to E3 is fixed with a test, or moved to `docs/backlog.md` with a reason; A10 is covered by A4's test.
2. `npm run check` is green locally and on `windows-latest` for every PR; `npm run build && npm run e2e` green for every PR that touches the UI or startup.
3. The PR corpus blocks every C1 form and passes the read-only forms; the guard lexer blocks the literal forms.
4. C3: the corpus has 0 false holds, `everyday.json` is at or under 2 %, and an adversarial round has at most 3 silent passes with no unknown program among them, within rounds 5 to 7; otherwise the open finds are listed and this line is reported as not met.
5. `bench:hook` is within the M2 spec 3.7 ceilings.
6. The two user decisions are recorded (C2 also as a note in the product spec 5.4).
7. PRs merged into `feat/m3-workflow` after the reviews above with no open blocking findings; `docs/progress.md` updated (done, next, gotchas, E3's result).

## Left to the builder

Names of helpers and tests, the exact list and word-list contents within the targets, the wire shape of the hold routes, the wording of messages within the E32 style, and how the trust action and the switch look (unslop checklist, `ui-reviewer`).
