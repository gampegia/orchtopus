# M3 wave 2, slice A: the gate loop: design

Date: 2026-12-14
Status: draft for the user's approval. The real-CLI spike of 2026-12-14 (Claude Code 2.1.332, Haiku; record `docs/spikes/2026-12-14-m3-w2-gates.md` on branch `spike/m3-w2-gates`, commit 0586c7f; cited as "the spike") answered the open points; "Spike results" lists them, and where one sample carries the design, the fallback that stays. Not yet read by a red-team reviewer.
Base: `feat/m3-workflow` at 54b7c76 (all of M2, plus the wave 1 spec and plan). Wave 1 is not implemented yet; this slice builds on its tasks (see "Depends on wave 1").
Parents: product spec `docs/specs/2026-11-26-orchtopus-product-design.md` (5.4, 5.6, 5.7, section 10), addendum `docs/specs/2026-11-27-claude-code-best-practices-addendum.md` (D4), the review page template spec `docs/specs/2026-11-28-review-page-template-design.md` (cited as "template spec"), the M2 spec `docs/specs/2026-11-30-m2-needs-you-design.md` (cited as "M2 spec") and the wave 1 spec `docs/specs/2026-12-14-m3-wave1-needs-you-fixes-design.md` (cited as "wave 1"). Where this spec and those differ, this spec wins for slice A.
Lead for this phase: Fable 5.2 [EV-M2].

Marking: **User decision** = the user decided (2026-12-14 unless dated). **Lead decision** = the lead decided on the user's behalf; the user can overturn it at approval. **O** = an own default, a setting, with its reason [evidence rule]. Evidence ids point to `docs/evidence/claude-code-setup.md`; rows EV-H27 to EV-H35 are new with this spec.

## Intent

A session works through the superpowers phases: brainstorming, spec, plan, implementation. Today the user finds out where a session stands by reading its terminal, and approves a spec or a plan by typing into it.

With this slice the user sees the phase of every session in the app, and the session waits for him at two points, the spec and the plan. He reads the document on a designed page, writes notes where he disagrees, and clicks Approve or Ask for changes. The session revises, the card comes back, and he sees what changed since the revision he last read. He never has to go to the terminal for this.

Why now: after M2 the app tells the user that a session needs him. A spec or plan approval is the most valuable thing he decides in a session, and it is the one decision that still lives only in the terminal.

## Goals

- A new case kind for spec, plan and the short statement, on the M2 case model: card, inbox entry, toast, session word.
- The session reports the gate itself, deterministically, with the document's path. The report works with the app closed.
- An approval is bound to one revision of the Markdown, by hash, and to a revision the user opened.
- Notes per section plus one general note, sent together; the next revision shows what changed.
- Three workflow levels per session (Full, Short, None), a per-project main switch, and a per-project choice of where specs and plans live.
- A phase display that shows only a passed gate as green.
- The Stop hook check (addendum D4) for fast project checks.
- Every item has a check an agent can run without a person.

## Non-goals

- Slice B: side chat, advisor, handoff (F39, F49, F61, F63 beyond what the PTY delivery already does). The "Ask the advisor" button is not shown.
- M4: the automatic gates before a PR, the review council, the review detail, the PR release, and the reset of those gates after a change request.
- Goal runs (D5).
- Editing the document in the app (F50's rendered editor, F38's "editor on the file"). The user's decision of 2026-11-28 replaced the rendered editor as the default view; this slice ships the review page and a read-only Markdown view. The user changes a document through notes.
- Blocking edits before an approval. Enforcement stays light (product spec 5.4).
- The parts of the template spec listed under "What this slice builds from the template spec" as left out.

## Anti-goals

- A gate card approves something other than the revision the user saw.
- Anything but the app's UI approves a gate: not a hook, not the report, not a toast, not the session through the API, not the review page.
- A session waits at a gate and nothing in the app says so.
- A phase is shown green by guesswork (a skill was invoked, a file exists, a box is ticked).
- The review page, which a session writes, can run code, load anything, cover the app's buttons or look like one.
- A failing end-of-turn check hides a gate card, or sends the session back to work while a gate card is open.
- Document text, notes or prompts end up in the event log, the spool or a log file.
- A check that needs a person at the screen is the only proof that something works.

## Facts checked on 2026-12-14

From the code at 54b7c76:

- The workflow instruction is one building block (`building-blocks/workflow-instruction.md`, version 1.0.0). `writeSessionFiles` (`src/main/base-setup/settings.ts`) renders it with `branch` and `defaultBranch` into `<state>\sessions\<id>\system-prompt.md`; the adapter passes it once, at `claude --bg`, with `--append-system-prompt-file` (`src/main/adapter/background-adapter.ts`). The files are rewritten at every app start. That a running session does not read the file again is inferred.
- `StartSessionInput` (`src/main/sessions/session-service.ts:67`) has no workflow field; `SessionType` is `'feature'` only.
- The `check` mode of the hook helper (`src/hook-helper/modes/check.ts`) runs on every `PreToolUse` of `Bash|PowerShell` with `timeout` 600 and `onFailure: "block"`. It finds its session through `ORCHTOPUS_SESSION`, sends only after a verified hello, and already spools records when the app is down (`park-spool.ts`).
- The envelope never carries tool input (`src/shared/hook-envelope.ts`); `Stop.last_assistant_message` is a memory-only field.
- `Stop` is written as an async state hook only (`STATE_HOOK_EVENTS`). There is no blocking Stop hook.
- Case kinds: `permission`, `question`, `danger`, `auto-block`, `auto-paused`, `stalled` (`src/shared/cases.ts`). One transition table; `parked` exists for danger only. `decide` delivers through the PTY only for auto-block and danger (`case-decide.ts:196-199`).
- A PTY turn is one line plus Enter, at most 2,000 characters (`pty-message.ts`), typed only into an idle session with no live prompt and confirmed by the `UserPromptSubmit` prompt hash (`pty-delivery.ts`).
- A turn that ends with `agents` `blocked / idle` opens a text question case, "Answer in the terminal" (`signals.ts:104-127`), unless a permission, question or danger case of the session is open.
- Deny rules: `Edit(<state>/**)` and `Edit(<data>/**)` (`deny-rules.ts`); the two folders are the same by default. A deny rule cannot be overridden by an allow rule (addendum D1).
- Project config (`project-config.ts`, schema version 1) already holds `checkCommands` (`test`, `lint`, `typecheck`), detected when the project is added.
- The renderer CSP is `default-src 'none'` with no `frame-src` (`security.ts`); `hardenWebContents` refuses every subframe navigation. The main column knows two views, `sessions` and `inbox` (`renderer/state/store.ts`). `StateSignal` has no violet value; `DESIGN.md` has `signal.plan` and a row for the spec or plan card.
- superpowers 7.0.2, read from the installed plugin [EV-H33]: `brainstorming` writes the design doc to `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` ("your human partner's preferences override"), allows a short design doc for a small change, and builds nothing before the doc is approved; after approval it invokes `superpowers:writing-plans` and no other skill. `writing-plans` saves to `docs/superpowers/plans/YYYY-MM-DD-<feature-name>.md` and ends with an execution handoff: it asks the user to review the plan and to choose between subagent-driven and native execution, unless a method "has already been supplied".

From the official docs (newest release 2.1.346; installed on the build machine: 2.1.332):

- `PreToolUse` with matcher `Skill` fires when Claude calls the Skill tool. A skill the user types as `/name` skips `PreToolUse` and fires `UserPromptExpansion` with `expansion_type` (`slash_command`), `command_name` (for example `superpowers:brainstorming`), `command_args`, `command_source` and `prompt`. The field names of the Skill tool's `tool_input` are not documented. There is no documented `skill.prompt` mods event; nothing here builds on one [EV-H27].
- `Stop` fires when Claude finishes responding and carries `last_assistant_message`, `stop_hook_active` and `background_tasks`. A hook blocks with JSON `decision: "block"` plus `reason`, or with exit code 2. Claude Code ends the loop after 8 continuations in a row (reset by a tool call; `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`). Command hooks time out after 600 s by default. 2.1.337 fixed Stop hooks receiving an earlier turn's `last_assistant_message` [EV-H28], [EV-H2].
- `Notification` has the `notification_type` values `idle_prompt` and `agent_needs_input`; which one fires for a question in plain text is not documented [EV-H29].
- `AskUserQuestion` fires `PreToolUse`; a hook can answer it with `permissionDecision: "allow"` and `updatedInput` holding `questions` and `answers` [EV-H16].
- `claude --resume <session> "prompt"` is documented as sending a prompt to a running background session as its next turn, refused when the prompt starts with `/` or `!` or when the session waits on an answer. The spike saw otherwise (below) [EV-H30].
- 2.1.345: after a question, the other planned actions of that reply no longer run; auto mode ignores approvals from skill, command and agent hooks. 2.1.346: `PreToolUse` and `PermissionRequest` hook scripts are checked by auto mode [EV-H31].

From the spike (2.1.332, one sample each unless noted):

- Claude invoking a skill fires `PreToolUse` and `PostToolUse` with `tool_name: "Skill"`; `tool_input` is `{ skill: "<name>", args: "<one string>" }` [EV-H27].
- A typed `/skill args` fires `UserPromptSubmit` first, with the raw typed text as `prompt`, then `UserPromptExpansion` about 0.9 to 1.0 s later with `expansion_type: "slash_command"`, `command_name`, `command_args`, `command_source` and `prompt`; no `PreToolUse` for `Skill` fires (2 of 2). Phase detection therefore needs both events [EV-H27].
- A turn that ends with a question in plain text fires `Stop` with `last_assistant_message` and `stop_hook_active: false`. `Notification` with `idle_prompt` comes 60.7 s after it, and no other notification type fired. `Stop` is the signal [EV-H29].
- `PreToolUse` gets the whole command in `tool_input.command`. A deny whose reason says the request is registered and to end the turn and wait: Claude ran nothing else and ended its turn; it reads the reason as `PreToolUse:Bash hook error: <reason>`; no `PermissionDenied` and no `PostToolUseFailure` fired. An allow with `additionalContext` also works in manual mode: no prompt, the command ran, Claude quoted the context [EV-H34].
- Text plus Enter typed into the attached terminal, as `pty-delivery.ts` does it, gives `UserPromptSubmit` 178 ms later. A text that starts with `/` is taken as a slash command [EV-H35].
- `claude --bg --resume <id> "text"` against a running session starts a copy with a new id; it reaches the same session only after `claude stop`. Answers to a running session go through the terminal only, never through `--resume` [EV-H30].
- A Stop hook that returns `{"decision":"block","reason":...}` makes Claude continue; the next `Stop` carries `stop_hook_active: true` and the new `last_assistant_message`, with no `UserPromptSubmit` in between [EV-H28].
- A `SubagentStop` with an empty `agent_type` followed a turn that ended with a go-ahead question (it looks like Claude Code's own prompt suggestion; inferred). Sessions load the user's own instructions and plugins, so Claude may answer in the user's language.

## Constraints

- **Minimum Claude Code version: 2.1.332, unchanged. Lead decision.** [EV-H32] The gate report uses a `PreToolUse` deny with a reason, and the Stop hook check uses the documented `decision: "block"` and `stop_hook_active`; all of these exist on the M2 floor, and the slice needs no hook approval, so the auto mode change of 2.1.345 does not touch it. `UserPromptExpansion` exists on 2.1.332 (the spike), so its hook needs no version switch. One part depends on the version and degrades on its own: the waiting hint shows `last_assistant_message` only from 2.1.337, because before that the text can belong to an earlier turn. The contract run is done on 2.1.332 and repeated on the newest release once it is installed, because the spike ran on 2.1.332 only.
- **The app never reads meaning from Claude's prose.** A session may answer in any language. Gates, phases and checks rest on events, exact command forms, hashes and files; `last_assistant_message` is only shown.
- CI has no Claude Code login: everything CI tests runs on the fake CLI and recorded fixtures.
- Public repository, English, demo names only.
- The threat model is the M2 one: accidents and Claude's normal tool use, not a hostile process of the same user. The review page gets stricter treatment than that, because its content is written by a model from text that can come from anywhere (an issue, a web page, a file).

## Approaches

**User decision: the gate loop is slice A. Lead's architecture pick: approach 1; the user confirms it with this spec.**

| | Approach | Trade-off | Decision |
|---|---|---|---|
| 1 | **The session reports the gate.** The workflow instruction tells the session to report a ready spec, plan or short statement to Orchtopus with the document's path, then to end its turn. Orchtopus opens a gate case; the user's decision goes back as a normal message. | Deterministic: the card opens on an explicit signal with an exact path, and the session knows it was heard. Depends on the session following one instruction; when it does not, approach 2 is the net. | **Chosen** |
| 2 | **Reading along.** Orchtopus infers the gate from skill events, from spec and plan files and from a turn that ended waiting. | Needs nothing from the session. But a skill event says "started", not "ready"; a file can be half written; and the Skill tool's input fields are undocumented. A card opened by inference could show a document the session is still writing. | **Fallback only**: the phase display, and a hint when a session waits without having reported |
| 3 | **Enforcing.** A hook blocks edits until the plan is approved. | The gate cannot be skipped. But it blocks the user's own work in the session and invites loops. | **Rejected**: the user chose light enforcement (product spec 5.4) |

## Design

Each item has an id for the plan and an acceptance line with checks an agent can run. Sizes are in "Lanes and sizes".

### 1. The gate report

**G1. The report is a marker command that the `check` hook answers and that never runs. Lead decision.**

- The session runs, as the whole text of one Bash or PowerShell tool call:

  `orchtopus-gate <kind> <path>`

  `<kind>` is `spec`, `plan` or `short`. `<path>` is the document's path, relative to the session's working folder or absolute, optionally in double quotes, at most 400 characters, without `"`, `$`, a backtick, `;`, `&`, `|`, `<`, `>`, a line break or a control character.
- One pure module, `src/shared/gate-report.ts`, holds the exact pattern, the kinds and the receipt texts. The helper, the guard's lexer and the app import it, so all hosts agree (the M2 pattern for the park reason).
- The existing `PreToolUse` hook on `Bash|PowerShell` (`check` mode) recognises the form first, before any parser loads, so an ordinary command pays one regular expression. No new hook entry is needed.
- The helper sends the report to the app (`POST /v1/gates/report`, `hook` capability, after the verified hello) and then **always denies the call**, with a receipt as the reason. Nothing is executed, in any permission mode: a hook's deny holds in every mode (addendum D1), so the report needs no permission prompt, no allow rule and no classifier verdict.
- Receipts, built by the helper from the outcome code (it never passes server text on; a revision is checked as hex first):

| Outcome | Reason Claude reads |
|---|---|
| opened, updated or unchanged | "Gate reported to Orchtopus: spec, revision 3f2a9c1d04be. This is a receipt, not an error and not an approval. End your turn now. The user's decision arrives as your next message." |
| app not reachable, not ready, or no answer in 3 s | "Orchtopus is not running, so the report was saved; the user sees it when Orchtopus starts. This is a receipt, not an error and not an approval. End your turn now and wait for the user's message." |
| refused | "Gate report not accepted: <reason>. <next step>." One line per refusal code, from the shared module. |
| session runs at level None | "This session runs without gates. Go on without waiting." |
| first word is `orchtopus-gate` but the form is wrong | "Not a gate report. Run exactly: orchtopus-gate spec|plan|short <path>." No report is sent. |

- 3 s (**O**) is the whole network budget of a report: the call sits in the session's turn, and a saved report is as good as a delivered one.
- **App down.** The helper writes one file per report to `<state>\spool\gates\` (kind, path, cwd, session id, `tool_use_id`, time; no document text), then answers with the "saved" receipt. The spool import replays each record through the same code path as a live report, right before ready. So the card binds to the file as it is on disk at import time. A replayed report never toasts (M2 spec 4.5).
- **Other hosts.** The guard's `tool.call` runs before the hook and would ask the detector, which holds unknown programs after wave 1 (C3c). The guard's lexer therefore passes the exact form, and a wrong form whose first word is `orchtopus-gate`, on with `next(e)` without classifying; the hook answers both. The detector returns `pass` for the exact form only, and only for host `tool-call` (wave 1, Task 0). In `skill-check` the form is denied with "Report the gate from a normal command." The `PreToolUse` state event of the call is logged as today (tool name and input hash, no text).
- **A helper error** on a recognised report ends as today's blocking modes do, with a deny; the text is "The gate report could not be recorded. End your turn and tell the user in the terminal." The waiting hint (P3) then covers the session.
- **Observed.** After a deny whose reason says the request is registered and to end the turn and wait, Claude ran nothing else and ended its turn; no `PermissionDenied` or `PostToolUseFailure` fired, so no M2 signal mistakes the report for a refused command [EV-H34]. The same happened after a park denial [EV-H23]. Both are single samples, so the allow shape below stays as the fallback, behind one switch in the shared module.
- **Why deny and not allow with context. Lead decision.** The spike showed both shapes working. Deny is chosen because it holds in every permission mode and on every release: a hook's allow is ignored by auto mode from 2.1.345 on, so the allow shape would hand the command to the classifier there, and it needs a real program to run and a rule for it. With deny nothing runs at all. The cost: Claude Code prints the receipt in the terminal as `PreToolUse:Bash hook error: ...`. The receipt text therefore starts with "Gate reported to Orchtopus" and says it is not an error, and the user of the app reads the card, not that line.

Considered for the mechanism and not chosen:

| Candidate | Why not |
|---|---|
| A real helper executable the session runs (`<state>\bin\...gate.cmd spec <path>`), answering on stdout | It has to pass the permission system in every mode: a prompt in manual mode, the classifier in auto mode, and wave 1's `unknown-program` hold for a path under the user profile. Each needs an exemption, and an exemption for "a program in Orchtopus' folder" is exactly what the hold is for. |
| A marker line at the end of the reply, read from `Stop.last_assistant_message` | Free text: the model can wrap it, quote it or leave it out. The session gets no receipt. It couples the report to the hook that also runs the end-of-turn check. It needs 2.1.337. Kept as the last fallback. |
| A harmless real command (`echo orchtopus-gate ...`) that the hook allows, with the receipt as `additionalContext` | Observed working in manual mode [EV-H34]. Not chosen: auto mode ignores the hook's allow since 2.1.345, a command really runs, and the terminal shows no error-flavoured line, which is its one advantage. Kept as the fallback. |

**G2. What the app does with a report.**

1. The session comes from the hook token (M2 spec 1.2). The body is a strict object: kind, path, cwd, `tool_use_id`, report id. It has no field that could carry a decision; an unknown field is refused (422, audit event).
2. Level and order checks: level None → "without gates". Level Short accepts `short` only; level Full accepts `spec` and `plan`. A `plan` report is refused while the session's spec gate is open, or while its last spec gate ended with a change request and no newer spec report followed ("The spec is not approved yet. Report the spec again when it is revised."). A session that never reported a spec may report a plan (the user handed it a spec).
3. Path: resolved against the hook's cwd with the link-safe walk of wave 1 (D2, `src/shared/links.ts`; never follows a link to a network path). It must name a regular `.md` file inside the session's worktree or inside the session's document folder (W4), at most 1 MiB (**O**: the 750-line M1 plan has about 60 KB).
4. Revision: the file is read as UTF-8 and normalised as in the template spec, check 1 (BOM dropped, CRLF to LF, ticked task boxes opened). `revision` is the SHA-256 of that text. Ticking a step later does not change it.
5. Snapshot: the normalised Markdown is written, atomically, to the app's own store `<data>\projects\<project-id>\reviews\<session-id>\<kind>\<first 12 of the hash>.md`. Sessions cannot write there (`Edit(<data>/**)`). The view, the diff and the approval all work on this snapshot, never on the file the session can still change. **Lead decision**: this is what makes "the revision the user saw" a fact.
6. Review page: the app looks for the session's page of this revision (V1), checks it, and copies a page that passes next to the snapshot.
7. The gate case opens or is updated (G3), the events are logged, the receipt is answered.

- **Rate limit.** At most 6 accepted reports per session in 10 minutes (**O**: a revision round takes minutes; six covers a spec and a plan with quick fixes and stops a loop). Beyond it the report is refused ("Too many gate reports. End your turn and wait for the user."), with one audit event per window. A report with the kind, path and revision of the open case is "unchanged": it only counts on the case ("Reported 2 times"), like identical asks in M2 spec 4.3.
- Acceptance: unit: the pattern accepts and rejects a table of forms (quotes, both shells, separators, substitutions, a path with a space); every outcome gives its receipt text; a body with an extra `decision` field is refused with an audit event. Process on the fake CLI (new fixture `PreToolUse.gate-report`, Bash and PowerShell): a report opens a gate case, the tool call is denied, nothing ran (spawn registry); with the app down a spool file appears without document text and the next start opens the case without a toast; a path outside the worktree, a link to a network path, a 2 MiB file and a seventh report in 10 minutes are refused with their reasons; guard parity on the mods runtime stub: the exact form reaches the hook unclassified, and the detector passes it for `tool-call` only.

### 2. The gate case

**G3. One new case kind, `gate`. Lead decision.** One kind with a `doc` fact (`spec`, `plan`, `short`) instead of three kinds: every table of the case model gets one row.

- Facts (all without document text): `doc`, the path (relative where possible, through `redact`, capped at 256), `revision`, `revisionNo` (1, 2, ... per session and doc), `round` (how often this doc's gate was opened anew), size in bytes and lines, the page status (`ok`, `missing`, `stale`, `rejected` with a reason code) and template version, `viewedRevision`, `drift`, the workflow level.
- Key: `(session, gate, "gate:<doc>:<round>")`. At most one gate case per session is `open`.
- Label and colour: the violet `signal.plan` with the word "Spec", "Plan" or "Short plan" (`CLAUDE.md`, UI; `DESIGN.md` section 3). `StateSignal` gains `plan`.
- Counted in the needs-you count. Rank in the inbox, the Then strip and above the session: after permission and question, before auto-block (**lead decision**: a held command or a live prompt blocks a running turn; a gate blocks an idle session).
- Toast: on by default, titles "Spec ready for review", "Plan ready for review", "A session is ready to start"; the private body of M2 spec 4.5.
- A gate case has no asker and no deadline, so it has no `parked` state, no `waitUntil` and no terminal fallback text.

States and transitions, added to the one table of M2 spec 1.1:

| From | Signal | To | What follows |
|---|---|---|---|
| none | an accepted report, live or replayed from the spool | `open` | card, inbox entry, toast (live only) |
| `open` | a report of the same doc with a new revision | `open` | `gate.revised`: new snapshot, `revisionNo` + 1, `viewedRevision` and `drift` cleared; the card says "Revision 3 arrived" |
| `open` | the document on disk no longer hashes to the case's revision | `open` | `gate.drifted`; Approve and Ask for changes are refused until a new report or the user's "Use the file as it is now" (G4) |
| `open` | the user approves or asks for changes (compare-and-set, G4) | `decided` | `case.decided` first, then the PTY turn and `case.delivered` (G5) |
| `open` | the user's own next turn in the terminal (`UserPromptSubmit` whose hash Orchtopus did not type) | `closed-elsewhere` | "Answered in the terminal" (G6) |
| `open` | session gone or removed (the app's own signals; wave 1 A2) | `closed-elsewhere` | drafts and queued turns are dropped |
| `open`, doc `short` | the user raises the level to Full (W3) | `closed-elsewhere` with the new close signal `level-raised` | the Full instruction goes to the session |
| `decided` | the same decision again | `decided` | no-op (M2 rule) |

- A gate case ignores `turn-stopped`, `terminal-answer`, `tool-finished`, `idle-without-stop` and `request-closed`: the session ends its turn right after it reports, so the `Stop` that follows must not close the card. This uses the per-kind signal filter that wave 1 adds for stalled and auto-paused cases (A3).
- The text question case of M2 does not open while a gate case of the session is open: the turn ended at the gate, and the gate card says so.
- A gate case is not a live prompt for the PTY delivery (typed text would not answer a dialog), so it never keeps a turn from being typed.
- **Session word.** A session with an open gate case shows "needs you" through wave 1's overlay (A4): one count, one word. The row and the header add what kind of need it is, from the highest-ranked open case of the session: "needs you · Spec" with the violet lamp, "needs you · Permission" with the amber one. **Lead decision**: a second word such as "review" would split the needs-you count that the title note, the badge and the status bar share.
- **Stopped session.** A gate case stays open when its session is stopped (`agents` still lists it as `stopped`): the document is still on disk and the user may decide later. A decision on a stopped session is logged and its turn waits ("Waiting to deliver: the session is stopped", with Resume). It closes only when the session is gone or removed.
- **Restart.** Cases are a projection of the log, so the card is back. At ready the app hashes each open gate's document again and sets `drift` where it differs. A decided gate whose turn was not confirmed shows "Not delivered" with "Send again" (M2 spec 1.5); it is never re-sent on its own.
- **After a final state.** A new report of the same doc opens a new case with `round` + 1 and the next `revisionNo`: after a change request this is the card that "comes back"; after an approval it says "Spec changed after your approval", and the earlier approval is shown as "for an older revision" (F3).

**G4. What binds an approval to a revision.**

- The decision body carries the `revision` the client showed. New decision kinds: `approve` and `request-changes` (with the notes, N1).
- The server refuses, in the same transaction as the compare-and-set:
  - 409 `revision-changed` when the body's revision is not the case's current one ("A newer revision arrived. Read it first.");
  - 409 `document-changed` when the file on disk, read and normalised now, does not hash to the case's revision; the case gets `drift`;
  - 409 `document-missing` when the file is gone;
  - 422 `not-viewed` for an `approve` when no `gate.viewed` event exists for this revision. The view logs `gate.viewed` once it has shown the revision (page or Markdown). For doc `short` the statement is on the card itself, so showing the card counts.
- A drifted gate offers "Use the file as it is now": a `ui` action that takes a new snapshot as the next revision (marked "taken by you", page status `stale`). It exists for the case where the user edited the file himself.
- While a gate is open the app watches the document's folder (debounced, with a stat on the sweep tick as the fallback) only to show drift early. The check at decide time is the one that counts.
- Acceptance: the state x route grid (M2 spec 4.7) gains the gate rows and every refused transition. Unit with a fake clock and a temp repo: approve with an older revision → 409 and no `case.decided`; the file changed after the report → 409 `document-changed`, `drift` set, and both decisions refused until a new report or "Use the file as it is now"; approve without `gate.viewed` → 422; a ticked checkbox does not drift. Process: report twice with the same text → one case, counter 2; report a new revision → the same case, `gate.revised`; a `Stop` after the report leaves the case open; session removal closes it with `session-removed` and deletes its draft; a stopped session keeps it; restart with an open gate and a changed file shows drift; stream equals snapshot over random gate events.

**G5. How the decision reaches the session.** Through the existing PTY delivery, unchanged (M2 spec 1.5), and never through `claude --resume`: against a running session that starts a copy with a new id [EV-H30], while a typed line is confirmed by `UserPromptSubmit` within 0.2 s [EV-H35]. `case.decided` is logged before the turn is queued; `case.delivered` follows the confirming `UserPromptSubmit`. Every turn is one line, built from fixed text that never starts with `/` or `!`; anything from the user or the session sits in quotes after it, never first on the line.

- **A decision while the session cannot take a turn.** Enter typed into a permission prompt would answer the prompt. The delivery's own rule already prevents it: nothing is typed while the session has a live prompt case, is busy or has `waitingFor` set. A gate decision made then is logged and its turn waits; the card says "Waiting to deliver: the session has an open prompt" (or "is working", "is stopped") and delivers when the rule allows. It is not refused: the user decided on a revision, and that stays true. If the document changes while the turn waits, the next report opens a new round as after any final state.

| Decision | The typed turn |
|---|---|
| approve, spec | `Spec approved in Orchtopus (revision 3f2a9c1d04be of "docs/superpowers/specs/2026-12-14-report-export-design.md"). Go on to the plan.` |
| approve, plan | `Plan approved in Orchtopus (revision 81c07e2a9f10 of "<path>"). Start the implementation with subagent-driven development.` The method is the project's setting (W2). |
| approve, short | `Go. Your short plan is approved in Orchtopus (revision 5d1e44b0a3c7). Start the work.` |
| request-changes | `I ask for changes to the spec (revision 3f2a9c1d04be). My 3 notes are in "<notes file>". Address each note, update the document and its review page, report the gate again, then end your turn.` |

- The notes go into a file, not into the line. **Lead decision**: a typed turn is one line of at most 2,000 characters, and notes are several paragraphs. The app writes `<session documents>\notes\<doc>-r<revisionNo>.md` after `case.decided` and before the turn is queued:

  ```
  # Change request: spec, revision 3f2a9c1d04be
  Document: docs/superpowers/specs/2026-12-14-report-export-design.md

  ## Notes by section

  ### 1. Approaches
  Section 1 of 2 with a note. <the note as written>

  ### 2. Done when
  <the note as written>

  ## General
  <the general note as written>
  ```

  Each section heading is the anchor's label (N1). Control characters other than line breaks and tabs are removed; hidden and bidi characters are written as visible markers (M2's `showHidden`). Limits (**O**, to bound one request): 50 notes, 4,000 characters per note, 40,000 in total; the view counts down before the limit.
- The file stays in the session's document folder as the record of what was asked, and the next round's view reads it (V5). It is deleted with the session.
- Fallback if the session cannot read its document folder (contract check C2): the notes go inline, `(1) Section "Approaches": "..." (2) ...`, with a total limit of 1,500 characters and a counter in the view.
- Acceptance: unit: each turn text for each doc; a path with a quote can never be reported (G1), so none reaches a turn; a note that starts with `/` or `!` is never first on the line; the notes file for a fixture set equals a golden file. Process: Ask for changes on the fake CLI gives `case.decided`, the notes file, one typed turn and `case.delivered` in that order; a busy session gets the turn only when idle; after a restart the card says "Not delivered" and "Send again" types the same text.

**G6. When the user answers in the terminal first.**

- The gate case closes as "Answered in the terminal" on the user's own next turn, like every M2 case. Orchtopus does not know whether that turn was an approval, so the phase display shows this gate as "answered in the terminal": a neutral mark with those words, never green (P1).
- The workflow instruction covers the other half: "If the user answers a gate in the terminal with anything other than a clear approval, report the gate again before you end that turn." If the session reports again, a new card opens. If it ends the turn waiting without a report, the waiting hint (P3) shows. If it goes on to the next phase, nothing waits.
- A card decision that loses the race gets 409 "Already answered in the terminal" (M2 spec 4.2).
- Acceptance: process: a user prompt while a spec gate is open closes it with `next-turn`; the phase strip reads "answered in the terminal"; a later Approve gets 409; a new report after it opens round 2.

### 3. Phases

**P1. The phase model.**

| Level | Steps |
|---|---|
| Full | Brainstorm → Spec → Plan → Build |
| Short | Short plan → Build |
| None | no strip |

Each step shows a mark with a word. Review and PR join the strip in M4.

| State | Shown as | Set by |
|---|---|---|
| not reached | ring, step name only | default |
| now | filled dot in `signal.running`, "now" | the newest phase signal (P2) |
| waits for you | violet lamp, "waits for you" | an open gate case |
| revising | dot, "revising" | a change request, until the next report |
| answered in the terminal | neutral mark, those words | G6 |
| approved | check in `signal.done`, "approved" | a gate approved in the app, for the revision still on record |
| approved, older revision | neutral check, "approved for an older revision" | a newer report of that doc, or F1 |

- **Only a gate approved in the app is green** (backlog, "Review inputs by milestone", M3). Brainstorm and Build have no gate in this slice, so they are never green; Build turns green in M4, when its gates pass. Ticked plan boxes are never shown as green progress.
- Where: the session row shows the current step's name after the state word; the session header shows the whole strip. Both carry words, so colour is never the only signal.
- Phases are a projection of logged events (gate events, the kept hook fields); a restart rebuilds them.

**P2. Phase signals, in order of trust.**

1. Gate events: a report puts its step at "waits for you"; an approval moves "now" to the next step; a change request puts the step at "revising".
2. Skill events, as hints for "now" only:
   - `PreToolUse` with tool `Skill`. The helper keeps one new envelope field, `skill_name`, taken from `tool_input.skill` and accepted only when it matches `^[a-z0-9:_-]{1,64}$`; `args` is never kept [EV-H27].
   - `UserPromptExpansion` (a new state hook; W1), which is the only event for a skill the user types: the helper keeps `expansion_type`, `command_name` and `command_source`, never `prompt` or `command_args` [EV-H27]. The `UserPromptSubmit` that comes about a second before it is the user's own turn and is handled as one (G6).
   - The names map to steps through the contract table (P4): `superpowers:brainstorming` → Brainstorm; `superpowers:writing-plans` → Plan; `superpowers:subagent-driven-development`, `superpowers:executing-plans` and `superpowers:finishing-a-development-branch` → Build. An unknown name changes nothing.
3. Files: at each `Stop` the app stats the spec and plan folders (W4) for a `.md` file created or changed since the session started. It reads no content. A new spec file moves "now" from Brainstorm to Spec.

A hint never sets "waits for you", "approved" or any green mark, and a gate event always wins over a hint.

**P3. A session that waits without having reported.**

- The net is the M2 text question case: a turn that ends with `blocked / idle` and no open gate shows "Question · Answer in the terminal". The trigger stays `Stop`: `Notification` `idle_prompt` comes a minute later and adds nothing [EV-H29]. No `SubagentStop` hook is written, so the `SubagentStop` with an empty `agent_type` that can follow such a turn reaches neither the gate nor the stall logic; if a later milestone adds that hook, it must drop events with an empty `agent_type`.
- When the session runs at Full or Short, the phase says Spec, Plan or Short plan is "now", and a document exists that no gate case covers, the card adds one line and one action: "The session seems to wait at the spec without having reported it." and **Ask it to report**. The click types "Report the gate to Orchtopus as your instructions say, then end your turn." Nothing is sent without the click.
- Sessions that do not use superpowers: the gates do not depend on it. The workflow instruction itself says when to write a spec, a plan or the short statement and how to report (W1). Without skill events the strip shows what the gate events and the files say.
- If the session asks for approval with `AskUserQuestion` instead of reporting, the M2 question card shows it with its options. An answer there is an answer to a question, not a gate approval: the step stays "now", not green.
- Acceptance: unit: the projection over event sequences, including "a skill event after an approval never removes the green mark" and "no sequence without an app approval gives a green mark" (property test over random hint events). Process (fixtures `PreToolUse.skill`, `UserPromptExpansion.slash-command`, with BOM and CRLF variants): each superpowers name moves "now"; a typed `/superpowers:writing-plans` does the same; an unknown skill changes nothing; `prompt` and `command_args` are in no event. The scenario `gate-no-report` (spec written, turn ends with a question, no report) shows the hint line, and the click types the turn.

**P4. The superpowers contract.**

- A building block, `building-blocks/superpowers-contract/<version>/contract.json`, lists what Orchtopus relies on: the tested versions (`7.0.2`); the skill names and their steps (P2); and per skill file a few anchors, each a pattern with a plain-words meaning. For `brainstorming`: the default spec folder `docs/superpowers/specs/`, the sentence that the partner's preferences override the location, the rule that nothing is built before the design doc is approved, the short design doc for a small change, and the hand-over to `superpowers:writing-plans`. For `writing-plans`: the default plan folder `docs/superpowers/plans/`, the execution handoff, the two methods, and the branch "an execution method has already been supplied".
- **In CI:** a test runs the anchors against excerpts recorded from 7.0.2 (`tooling/fixtures/superpowers/7.0.2/`, the matched lines with the MIT notice), and checks that the workflow instruction names only skills in the table. A changed contract or instruction fails until both agree.
- **At run time, how an update is noticed:** the plugin list Orchtopus already reads before every start (M2 spec 2.4) gives the installed superpowers version and path. For a version outside the tested list the app runs the anchors against the installed skill files, read-only and cached by version.
  - All hold: an FYI notice, once per version: "superpowers 7.1.0 is newer than the tested 7.0.2. What Orchtopus relies on still holds."
  - One fails: an inbox notice that names the anchor in plain words ("writing-plans no longer saves plans to docs/superpowers/plans/"), and skill hints for names outside the table are ignored. Gates keep working: they rest on Orchtopus' own instruction.
  - Not installed: the existing setup item.
- The contract run (T3) checks the same anchors against the installed plugin and that the pinned names arrive in the skill events.
- Acceptance: the CI test above; unit: the three run-time outcomes from fixture folders; a strict loader refuses a contract with an unknown field (backlog, "Strict file loading").

### 4. The spec and plan view

**V1. Who writes the review page, and where.** As the template spec says: the session writes it from a versioned template, right after the Markdown and again after every change, before it reports. The file goes to `<session documents>\reviews\<doc>\<first 12 of the revision hash>.html`. The session cannot write into `<data>` (deny rule), so the template spec's location under `<data>\projects\...\reviews\` holds only the app's own copy: at report time the app checks the page and copies a passing one next to the Markdown snapshot. The view shows that copy. A page written after the report is picked up when the view opens.

**V2. The page is untrusted content. Lead decision**, stricter than the template spec's hosting section.

- The page is parsed in the main process with an HTML parser that runs nothing (the builder picks it), under limits: 2 MiB, 20,000 nodes, depth 64, 500 ms (**O**: bounds work per page). Over a limit the page is rejected.
- The app does not show the session's file. It **rebuilds** the document from the parsed tree with an allow-list: the elements and attributes the template itself uses (`section`, `h1` to `h4`, `p`, `ul`, `ol`, `li`, `details`, `summary`, `pre`, `code`, `table` parts, `span`, `div`, `strong`, `em`, `a` with an `href` that starts with `#`; `class`, `open`, `lang` and the `data-` names of the markup contract). Everything else fails the template check: `script`, event handler attributes, `style` attributes, `form`, `button`, `input`, `iframe`, `object`, `embed`, `img`, `svg`, `link`, `base`, `meta` other than the four `orchtopus:` ones, any URL.
- The session's `<style>` block is dropped and the app's own copy of that template version's styles is put in, plus the active theme's tokens. This replaces the template spec's byte-for-byte comparison: the page cannot style itself.
- Anchor ids are assigned by the app during the rebuild, so the session cannot choose what a jump lands on.
- **Hosting.** The rebuilt document is served by the main process from its own scheme, `orchtopus-review://<view id>/page.html`, and shown in `<iframe sandbox="" referrerpolicy="no-referrer">` (no sandbox tokens: no script, no same origin, no forms, no top navigation). The response carries `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`. The renderer's CSP gains exactly `frame-src orchtopus-review:`. A view id is 128 random bits, valid while that view is open; the handler serves GET for live ids only and reads no path from the URL.
- Why a scheme and not the template spec's `srcdoc`: the renderer's CSP has no `frame-src`, so either way it changes, and a scheme is the narrowest value; an `srcdoc` frame inherits the renderer's policy and cannot be given its own by header; the session's HTML never passes through renderer code as a string (the renderer stays free of `innerHTML`); and the host can jump to a part by setting the frame URL's fragment, which settles the backlog's open spike about fragment navigation in an `srcdoc` frame. The header's `sandbox` holds even if the attribute were lost.
- `hardenWebContents` keeps refusing every subframe navigation except the load of a live review URL; fragment changes are in-page and are not navigations. `orchtopus:` links are not part of template 0.1.0.
- Every action is host chrome outside the frame. The frame has a visible border and the caption "Written by the session" in host chrome. With no `button`, `input`, `img` or own styles, a page cannot draw a control; it can still say something false in words, which is what the user reviews, with the Markdown one key away.
- Builder checks with their fallbacks: the initial load of the frame passes `will-frame-navigate` with the one exception (fallback: the `srcdoc` hosting of the template spec, with the `frame-src` value the check shows it needs); fragment navigation from the host works on the sandboxed frame (fallback: the outline scrolls nothing and the page gets in-page links at its top).

**V3. The checks and the fallback.** Checks 1 to 3 of the template spec run in main at report time and again when the view opens: revision (the page's `orchtopus:source-sha256` equals the case's revision), structure (plan: task numbers, step counts, and the hash of every step source against the same step cut from the Markdown; spec: the "Done when" count; both: the fixed sections once and in order), template (a known template version, the allow-list of V2).

| Result | What the user sees | Approve |
|---|---|---|
| all pass | the page, with "Matches the Markdown · revision 3f2a9c1d04be" | enabled |
| no page | the Markdown view, with "The session wrote no review page for this revision." and **Ask the session to write it** | enabled (decision 2) |
| revision or structure differs | the Markdown view, with "The review page is older than the Markdown." and the same action | enabled |
| template check fails or a limit is hit | the Markdown view, with "The review page was not shown: it contains a script element." (the reason in words) | enabled |

- The Markdown view is rendered by the app's own renderer into React elements: no raw HTML, links are text, images are not loaded. A second switch shows the plain text. Both read the snapshot.
- "Ask the session to write it" types one turn ("Write the review page for revision ... as your instructions say, then report the gate again.").
- Approval binds to the Markdown revision, never to the page. `case.decided` records the revision, the page status and the template version.

**V4. Sections and notes (N1).**

- The view has a rail, "Sections", built in main:
  - page view: one anchor per fixed section (`summary`, `needs`, `risks` or `done-when`, `flow`, `tasks` or `approach`, `info`), labelled with the template's own heading, and inside `tasks` or `approach` one per part (`data-review-part`), labelled with the part's text as plain text, capped at 80 characters;
  - Markdown view: one anchor per heading of level 1 to 3.
- Each anchor has **Add note**; one note per anchor, editable; below the list one **General note**. A note belongs to the revision it was written on. When a newer revision arrives, the drafts stay, marked "written on revision 2", and the user keeps or discards each.
- **Ask for changes** sends all notes together (G5); it is disabled with no note and no general note. **Approve** with unsent drafts asks once: "You have 2 unsent notes. Approve and discard them?"
- **Where notes live until sent:** `<state>\secret\drafts\gate-<case id>.json`, written on a pause in typing. The state folder is machine-local, and the secret folder is denied to the session's Read tool and held for shell reads (M2 spec 2.5, 3.2), so an unsent note is not readable by the session: nothing reaches a session without the user's click. The draft is deleted when the request is delivered, discarded, the case ends or the session is removed; at start, drafts without an open gate case are deleted. Until `case.delivered`, the sent text is kept there so "Send again" has it.

**V5. What changed since the revision I last saw.**

- The base is the newest other revision of this document for which `gate.viewed` exists. Without one there is no change display.
- Main compares the two Markdown snapshots: per heading section "changed", "new" or "removed", and a line diff inside each changed section.
- Shown as: a word after each changed heading in the rail; in the page view a rail group "Changed in the Markdown" (the page is the session's reading and cannot be mapped to lines); and a **Changes** mode that lists the changed sections with their removed and added lines, marked "removed" and "added" in words and with `-` and `+`, never by colour alone.
- The notes of the previous round are listed above it, "Your notes on revision 2", each with its section and "section changed" or "section not changed", so the user can check each note against the result.
- Acceptance for V1 to V5: unit: checks 1 to 3 on fixture pairs (a dropped step, a reworded step, a stale hash, a missing section, an unknown template version); the rebuild on a corpus of hostile pages (`script`, `onclick`, a `style` attribute, `iframe`, `meta http-equiv`, `base`, `img`, an external `href`, a `javascript:` link, a fake button, CSS in a second `style` block, 50,000 nodes): each is rejected with its reason, or rebuilt without the element where the allow-list simply drops it, and the output never contains anything outside the allow-list (property test over generated trees); the review scheme serves only live ids, GET only, with the headers above; the section diff on fixture pairs. e2e on the built app, window not taking focus: the page shows in the frame and the frame document has no script and made no request other than its own URL (request log); the hostile fixture falls back to Markdown with its reason; add two notes and a general note, restart the app, the drafts are back; Ask for changes; the fake session reports revision 2; the card says so; Changes mode lists the changed section and the earlier notes; Approve works only after the view showed revision 2.

**V6. Leaving the view, keys and accessibility (F40).**

- The store keeps a history of views. Opening the document view pushes it; **← Back**, **✕**, Esc and Alt+Left return to the view before (the session with its selection, or the inbox with its row), and focus goes back to the control that opened the view. Esc in a note field with text leaves the field first; the draft is kept either way.
- Keys: F6 moves between the view's regions (the precedent is the terminal); arrow keys move in the rail, Enter jumps, `N` opens the note of the selected section, `M` switches page and Markdown, `C` switches Changes, Ctrl+Enter approves. Enter alone never approves a spec or a plan; on the Short card Enter is Go, because the statement is on the card.
- A frame from another origin keeps key presses to itself. The page has no script and no input field, so main forwards the app's keys from `before-input-event` while focus is in the frame (builder check; fallback: the frame is not focusable and the host scrolls it).
- Basics: the frame has a title ("Review page: spec, revision 3"); the rail is a list with one tab stop; every state has a word; a live region announces a new revision; the decision bar is reachable without passing through the frame; motion follows the Windows reduce-motion setting. The page is static HTML with headings, lists and `details`, so a screen reader and the keyboard can use it as it is.
- Acceptance: e2e, keyboard only: open the view from the card, move through the rail, write a note, go back with Esc, land on the card that opened the view; the same from the inbox returns to the inbox row; a Playwright accessibility-tree snapshot of the view has a name for every control and the frame.

**What this slice builds from the template spec**

| Built | Left for later |
|---|---|
| Templates `review-page/spec` and `review-page/plan`, version 0.1.0, direction D, with the README a session follows | The decisions panel built from `data-need` items with options and defaults; in this slice the `needs` section is page content and the user answers with a note on it |
| The markup contract, the revision, structure and template checks (hardened to a rebuild, V2) | Live progress overlay for a running plan (`--done`, running steps) |
| Hosting in a sandboxed frame (by scheme, not `srcdoc`), theme tokens, part anchors | Rendering step sources as Markdown; they show as the verified preformatted text |
| The fallback to Markdown and plain text | Highlighting the part in view, read marks, per-part approval, `orchtopus:` links, the Session history link, the Advisor button (slice B) |
| Approval bound to the Markdown hash; old pages kept per revision | The `DESIGN.md` section for the review page (a docs follow-up in this slice's last task) |

### 5. Workflow levels, settings and document location

**W1. Three levels. User decision.**

- The new-session dialog gets one group, "Workflow", with three choices and one line each (wording: decision 3). The default is the project's default level (Full). With the project's main switch off, the group shows "Workflow is off for this project" and the session starts at None.
- `StartSessionInput` gains `workflow` (`full`, `short`, `none`); `session.created` logs it with the versions of the instruction blocks the session got.
- **How the level reaches the session:** building blocks, versioned and loaded at run time, rendered into the one system prompt file:
  - `workflow-instruction.md` (today's text on branch and PR rules), for every session;
  - `workflow-gates-full.md` or `workflow-gates-short.md`, appended for that level; nothing more for None.
- What the Full block says (the builder words it; D10 applies: short, only what the session cannot see, no emphasis in capitals):
  - where the spec and the plan go (`{{specDir}}`, `{{planDir}}`), stated as the user's preference, which superpowers lets override its defaults (P4);
  - when a spec or plan is ready for approval: write its review page as `{{reviewReadme}}` describes, run exactly `orchtopus-gate spec <path>` (or `plan`), then end the turn; the report replaces asking for approval in the chat;
  - the command does not run and its answer is a receipt, not an approval; the approval or the change request arrives as the user's next message;
  - after a change request: read the notes file, revise the document and its page, report again, end the turn;
  - if the user answers a gate in the terminal with anything but a clear approval, report again before ending that turn;
  - the execution method is already chosen (`{{executionMethod}}`), so the plan handoff asks only whether the plan is right (P4).
- What the Short block says: no full spec or plan; before changing anything, write in at most 15 lines what will be done, which files it touches and how it will be checked, to `{{shortFile}}`; run `orchtopus-gate short <path>` and end the turn; start after the user's Go; if the task turns out larger, say so under a heading "Larger than expected" in that file.
- The `UserPromptExpansion` state hook and the blocking `Stop` hook (S1) are added to the generated settings; the settings golden file gets one variant per level and per check setting.
- Acceptance: unit: the rendered prompt per level equals a golden file; the building-block test (D10) covers the new blocks; a start with each level logs it; the settings golden files. e2e: the dialog shows the three choices, Full preselected; with the main switch off the group is disabled with its reason.

**W2. Project settings.** `project.json` moves to schema version 2 with a `workflow` object; version 1 files get the defaults on read.

| Setting | Default | Notes |
|---|---|---|
| `enabled` (the main switch) | on | Off: new sessions start at None, and the project heading carries the words "Workflow off" (concept, "Exceptions": visibly marked). Running sessions keep their level. **User decision** (kept) |
| `defaultLevel` | `full` | preselected in the dialog |
| `documents` | `repository` | or `orchtopus` (W4). **User decision** (kept) |
| `specDir`, `planDir` | `docs/superpowers/specs`, `docs/superpowers/plans` | relative folders inside the repository, for `documents: repository`; the superpowers defaults |
| `executionMethod` | `subagent-driven` | or `in-session`; goes into the instruction and the Plan Go turn |
| `stopCheck` | see S1 | |

They sit in the project settings dialog that wave 1 introduces (Task 4.9), as a group "Workflow".

**W3. Raising Short to Full. User decision.**

- The session header of a Short session offers **Raise to Full**. Lowering a level and leaving None are not offered: a lower level would drop a gate from a running session without the session knowing why.
- On the click: `session.workflow-set` is logged; an open Short gate case closes with `level-raised`; the session files are rewritten with the Full block (they apply at the next process start); and one turn is queued under the usual delivery rules, so a busy session gets it after its current turn: "I raise this task to the full workflow. Stop building. Read "<rendered Full instructions in the session's document folder>" and follow it: write a spec and report it, then a plan." The strip switches to the Full steps.
- Acceptance: process: raise with an open Short gate closes it and types the turn; raise on a busy session types it when the session is idle; the context file and the prompt file carry Full afterwards. e2e: the header action exists only for Short.

**W4. Where specs and plans live, and the session's document folder.**

- `documents: repository` (default): the spec and plan folders of W2 inside the worktree. They are part of the branch and of the PR, as superpowers does it.
- `documents: orchtopus`: outside the repository, in the session's document folder; they never reach the PR.
- **The session's document folder.** Every session at Full or Short gets `<documents>\<project-id>\<session-id>\` with `reviews\` (pages it writes), `notes\` (change requests the app writes), `short.md`, the rendered instruction blocks, and, for `documents: orchtopus`, `specs\` and `plans\`. The session reaches it through Claude Code's additional directories (`--add-dir`, or `permissions.additionalDirectories` in the generated settings; contract check C2 picks the one that works with `--bg`).
- **`<documents>` is a folder of its own, beside the data folder: `<data folder>-documents`, by default `%APPDATA%\Orchtopus-documents\`. Lead decision** (decision 4 puts it to the user). The user's decision says "in the Orchtopus data folder"; a folder inside `<data>` cannot work, because the session must write there and `Edit(<data>/**)` is a deny rule that no allow rule overrides, and a deny rule with an exception is not documented. A sibling keeps the deny rules as they are. The path matching in the detector's `self-config` rule compares whole folder names, so `Orchtopus-documents` is not under `Orchtopus` (a corpus case pins it).
- What the session may write: its own document folder, by its additional directory. What it may not: the app's copies (snapshots, checked pages) in `<data>\projects\<project-id>\reviews\`, drafts in `<state>\secret\drafts\`, and everything else in `<data>` and `<state>`, as today.
- Removing a session deletes its document folder; the app's snapshots of reported revisions stay with the project, so "what did I approve" survives. The remove dialog says so when the project keeps documents in Orchtopus.
- Acceptance: unit: paths for both settings; the deny-rule list is unchanged except for nothing (golden file); `self-config` corpus cases: a write to `<documents>\...\reviews\x.html` passes, a write to `<data>\projects\...\reviews\x.md` holds. Process on the fake CLI: a report of a spec in the document folder is accepted, one in another session's folder or elsewhere outside the worktree is refused. Contract run: C2.

### 6. What a change request resets (F41)

**F1.** In this slice a change request does two things to the phases:

- a change request on the **spec** puts Spec at "revising", and a plan gate that was already approved becomes "approved for an older revision": the next plan report opens a new gate. The same happens when the session reports a changed spec after its approval;
- a change request on the **plan** puts Plan at "revising"; the spec stays approved (product spec 5.4).

**F2.** The session goes back to work by itself (the turn is typed), so its word becomes "running".

**F3.** The reset of the automatic gates (lint, tests, review council, Git check, PR release, CI) belongs to M4, where those gates are built. `case.decided` for a gate carries the doc, the revision and the decision kind, which is what the M4 gates runner will listen for.

- Acceptance: the phase projection tests of P3 cover both resets, including "a plan approved before a spec change request is never green afterwards".

### 7. The end-of-turn check (addendum D4)

**S1. What runs.**

- Per project, `workflow.stopCheck`: `enabled`, a list of commands (id, label, command line, confirmed or not), and `budgetSeconds` (default 60, **O**, [EV-H3]).
- **Proposed, then confirmed.** The proposal comes from the project's detected `checkCommands`: type check and lint are proposed as on, tests are listed as off (opt-in, D4). Nothing runs until the user has confirmed the list once, in the project settings, where each exact command line is shown (default: decision 1). The confirm dialog runs the danger detector on each line and does not offer one it would hold or block.
- **Where the commands come from.** From `project.json` in the data folder, which the session cannot edit, delivered through the session context file; never from the worktree (backlog, "Checks out of the change's reach"). A command such as `npm run lint` still resolves to a script the session can change. So at confirm time the app stores a fingerprint of the script text it resolves to (the package-script reader of M2 spec 3.2, on the project's main checkout), and the check compares it with the worktree's. A difference does not stop the check, since changing a script can be the task; the result is then reported as "passed (the check itself was changed in this session)", never as a plain pass, with one FYI notice per session. Stamps per commit and the full "judge changed" flag are M4.

**S2. The hook.** A second `Stop` entry, blocking, in mode `stop-check`, with `timeout` = budget + 30 s (**O**: the same margin as the park margin of M2 spec 2.2); written only when the check is enabled and confirmed. `onFailure` has no effect on Stop hooks [EV-H2]. The helper:

1. Reads `stop_hook_active`. When it is set, this stop follows a continuation the check itself caused: the helper never blocks again in this turn. It runs the commands once more only to report (pass: "fixed"; fail: "still failing"), within the same budget. **Lead decision**: D4's early exit means "no second send-back"; without the report-only run nobody would know how the fix attempt ended. Claude Code's cap of 8 stays the backstop.
2. **Gate first.** When the session has an open gate case, or reported a gate in this turn, the check is skipped and never blocks. The helper asks the app; with the app down it looks for a gate spool record of this turn. Reason: the turn ended at a document, and a block would send the session back to work while its card is open, which is the anti-goal. The skip is recorded as "skipped: a spec or plan waits".
3. Skips when nothing in the worktree changed since the last pass (a fingerprint of `HEAD` and `git status`, through the git runner).
4. Runs the confirmed commands one after another in the worktree root, hidden, with the remaining budget each. A command over budget is killed with its process tree and recorded as "skipped: over 60 s"; it is not a failure and does not block.
5. All pass: exit 0.
6. One fails, and `stop_hook_active` is not set: prints `{"decision":"block","reason":"..."}` and exits 0. The reason: "Orchtopus ran this project's check lint (`npm run lint`) at the end of your turn and it failed. Fix what the output shows, then finish.", followed by the last 60 lines of output, through `redact`, at most 4,000 characters. The round trip is observed: Claude continues, and the next `Stop` carries `stop_hook_active: true` [EV-H28].
7. Reports the results to the app (`hook` capability; spooled when the app is down): per command the outcome, duration, exit code, the output's SHA-256 and length, and whether the script fingerprint differed. The output text itself goes to the app as a memory-only field, like `last_assistant_message`, and is never logged or spooled.

**S3. What the user sees.**

- The session header has a "Checks" line: "Checks passed" (a neutral check mark; green stays reserved for gates), "Check failing: lint", "Skipped: typecheck took over 60 s", "Skipped: a spec or plan waits", "Not confirmed yet", "Off". The last output is one click away while the app runs.
- A skipped-over-budget command raises one FYI notice per session and command: "typecheck took longer than 60 s at the end of a turn and was skipped. Raise the budget or turn it off for this project."
- A check that still fails at the end of 2 turns in a row (**O**: the default fix-round number, [EV-H1]) raises an FYI notice: "lint keeps failing in report-export (2 turns). Open the session." It is a notice, not a case: there is nothing to decide in the app.
- While a turn is continued by a block, the session's word stays "running": the app knows the block from the result report and does not read the `Stop` before it as a turn end.
- The check is independent of the level: it also runs for a None session when the project has it on.
- Acceptance: unit (helper, fake clock, a fake command runner): `stop_hook_active` never blocks and still reports; a failing command blocks once with the reason text; a command over budget is skipped and its tree killed; an open gate skips the check; an unchanged worktree skips it; a changed script fingerprint marks the result; no output text in any event or spool line. Process on the fake CLI, which learns to honour a Stop block (continue the turn with `stop_hook_active: true`): the scenarios `stop-check-fail` (block, fix, pass), `stop-check-still-failing` (the notice after 2 turns) and `gate-and-failing-check` (report a spec with a failing lint: one gate card, no block, no second card). e2e: the Checks line and the confirm dialog.

### 8. Hardening and privacy

- **Event log, spool, logs.** Gate events (`gate.revised`, `gate.viewed`, `gate.drifted`, and `case.*` for the kind) carry ids, the doc kind, the path through `redact` and capped, hashes, counts, sizes, the page status and the template version. They never carry Markdown, page HTML, a note, the short statement, a typed turn or command output: for a decision the log keeps the number of notes and one SHA-256 over them, as M2 keeps a deny note. Hook envelopes gain only `skill_name`, `expansion_type`, `command_name` and `command_source`, short and pattern-checked. This extends M2 spec 5.4.
- **Where text lives.** Markdown snapshots and checked pages: `<data>\projects\<project-id>\reviews\` (app-written, shareable project content). Pages, notes files and, by setting, specs and plans: the session's document folder. Drafts: `<state>\secret\drafts\`. The secret sweep (M2 spec 5.6) seeds a marker into a spec, a page, a note and a check's output, and allows hits only in these places.
- **The report cannot decide.** `POST /v1/gates/report` has the `hook` capability and a strict body; every route that decides, marks a revision as viewed, takes "the file as it is now", raises a level or confirms check commands has the `ui` capability. The route table test fails for a route without a capability. A receipt says in its text that it is not an approval, and the instruction says the same.
- **A session that pretends.** A session can still go on without an approval: enforcement is light by the user's choice. It cannot make a step green, and the M4 release will check the gates.
- **Input from the session is untrusted:** the path rules and limits of G1 and G2, the rate limit, the page limits and the rebuild of V2. A turn the app types contains only fixed text, a hash, and a path that passed the report's character rules, in quotes.
- **Check commands** are the user's confirmed lines, run by the hook helper as a child of the session's own Claude Code process, in the worktree, with the session's rights. They are the one place where the helper starts a project program; the spawn registry test lists it.
- **Auto mode changes of 2.1.345 and 2.1.346.** Nothing in this slice returns a hook approval. Found on the way and outside this slice: M2's danger release answers `PreToolUse` with `allow`, which auto mode ignores from 2.1.345 on, so the classifier may judge a released command again; that needs its own check on a newer release.

## Testing without a person

**T1. In CI (fake CLI, fixtures, temp repos; no login, no visible window).** Every item above lists its checks. Across items:

- New fixtures under `tooling/fake-claude/fixtures/2.1.332/`, each with BOM and CRLF variants: `PreToolUse.gate-report` (Bash, PowerShell), `PreToolUse.skill`, `UserPromptExpansion.slash-command`, `Stop.stop-hook-active`. They are cut from the spike's recordings, with names and paths replaced by demo values.
- The fake CLI learns three things: to end a turn after a denied report as its scenario says, to continue a turn after a Stop block (with `stop_hook_active: true`, at most 8 times), and to emit the two new events. Scenarios: `gate-full`, `gate-short`, `gate-twice`, `gate-no-report`, `gate-terminal-first`, `gate-and-failing-check`, `stop-check-fail`, `stop-check-still-failing`.
- Playwright against the built app with `ORCHTOPUS_BACKGROUND_WINDOW=1`: the Full loop (spec card, view, notes, change request, revision 2, changes, approve, plan card, Go), the Short loop, raise to Full, the hostile page, keyboard only, the Checks line.
- Scripts against the local API: `scripts/gate-loop.mjs` drives a session on the fake CLI through the Full loop by API alone (report through the hook route with a hook token, decisions with the `ui` token of an instance started for the test), and asserts the event order and stream equals snapshot.
- Reviews as in `CLAUDE.md`: `security-reviewer` on G1, G2, G4, V2, W4 and S2; `ui-reviewer` and the unslop checklist on the card, the view, the dialog and the settings group; `privacy-reviewer` before every push.

**T2. The spike** is done ("Spike results"). Its record is merged into `feat/m3-workflow` with this slice's first PR, so the evidence rows point at a file on the branch.

**T3. The contract run with the real CLI**, by an operator agent, no user at the screen, decisions through the local API of an instance started with a debugging port (the method of the M2 run, `docs/spikes/2026-11-30-m2-contract-run.md`), in a demo repository `acme-app`, with model and effort set low by hand:

| Step | Pass when |
|---|---|
| C1 | A Full session with the task `report-export` brainstorms, writes a spec, reports it and ends its turn; the card opens within 2 s of the report |
| C2 | The session reads and writes its document folder without a prompt (`--add-dir` or `additionalDirectories` with `--bg`), and the review page is there |
| C3 | Approve types the turn, `case.delivered` follows, and the session goes on to the plan and reports it |
| C4 | Ask for changes with two notes: the session reads the notes file, changes the spec, reports revision 2; the view lists the changed sections |
| C5 | With the app closed the report is spooled, the session ends its turn, and the card is there after the start |
| C6 | An answer typed in the terminal closes the card; a second report opens a new one |
| C7 | A Short session reports its statement; Go starts it; Raise to Full on another Short session takes effect |
| C8 | The skill events carry the pinned superpowers names, and a typed `/superpowers:writing-plans` fires `UserPromptExpansion` |
| C9 | A failing lint blocks the stop once, Claude fixes it, the second stop passes; a report with a failing lint gives one card and no block |
| C10 | A session without superpowers skills (a project where the plugin is off) still reports at both gates |
| C11 | The installed superpowers passes the contract anchors |
| C12 | No document text, note or check output is in `state.db`, the spool or the logs (secret sweep on the run's folders) |

**T4. Only a person can do these.** They are recorded in `docs/progress.md` as not executed, with the reason:

- the toast banner of a gate on screen, its click, Notification Center and Do Not Disturb (an agent cannot see or click a toast);
- whether the review page reads well and looks right in both themes at real plan length (a judgement);
- a pass with a real screen reader and with Windows high contrast (the accessibility tree is checked in CI; speech and contrast themes are not);
- whether the three level texts and the card texts are clear to the user (decision 3).

## Spike results

The spike answered all six points on 2.1.332 (record: see Status). A fallback stays only where one sample carries the design.

| | Question | Result | Used by | What stays open |
|---|---|---|---|---|
| R1 | After a `PreToolUse` deny whose reason is the receipt, does Claude end its turn and wait? | Yes, one sample: nothing else ran, the turn ended, nothing followed in 20 s [EV-H34] | G1 | One sample on Haiku. Fallback, behind one switch in the shared module: the report becomes `echo orchtopus-gate <kind> <path>`, the hook allows it and gives the receipt as `additionalContext` (also observed working, manual mode). The recogniser, the route, the case and the view are the same. The contract run repeats the check on the session model (C1, C5) |
| R2 | The field names of the Skill tool's `tool_input` | `skill` and `args` [EV-H27] | P2 | Nothing. A hint only; a changed name costs the "now" mark, never a gate |
| R3 | Does `UserPromptExpansion` fire for a typed skill on 2.1.332? | Yes, 2 of 2, after `UserPromptSubmit`; no `PreToolUse` for `Skill` [EV-H27] | P2, W1 | Nothing |
| R4 | What fires when a turn ends with a question in plain text? | `Stop`; `Notification` `idle_prompt` 60.7 s later [EV-H29] | P3 | Nothing; M2's rule stays |
| R5 | Is a typed line taken as the next turn? Does `--resume` reach a running session? | Typed: yes, confirmed in 178 ms. `--resume`: no, it starts a copy [EV-H35], [EV-H30] | G5 | Typing into a session at a permission prompt was not run, on purpose; the delivery rule keeps the turn waiting (G5), covered by a process test |
| R6 | The Stop block round trip | `decision: "block"` continues the turn; the next `Stop` has `stop_hook_active: true` [EV-H28] | S2 | One sample, and what `agents` shows during the continuation was not recorded. Fallback: if a continuation proves unreliable in the contract run (C9), the check never blocks: it reports, and a failing check becomes an FYI notice with **Send to session** |

A changed result changes the paragraph it is named in and its fixture; no case state, route or view depends on which shape is used.

## Lanes and sizes

Task 0 runs first and alone. Lanes A to G then run in parallel, each in its own worktree, each task one PR into `feat/m3-workflow`; no two lanes edit the same file. Sizes in agent days: S 0.5, M 1, L 3.

**Task 0, shared names (M, 1).** Types, tables and behaviour-neutral stubs only; every existing test passes unchanged: case kind `gate`, decision kinds `approve` and `request-changes`, close signal `level-raised`, the gate facts and events, `StateSignal` `plan`, the notice kinds, the API types and the capability rows of the new routes, `StartSessionInput.workflow` and `session.created.workflow` (default `full` for old events), the project config types of schema 2, `src/shared/gate-report.ts` (pattern, kinds, receipt texts), the new envelope fields, hook mode `stop-check`, the document-folder paths in the path module, `MainView` `document` and the view-history shape, the building-block names. The tables that are keyed by case kind (`CASE_RANK`, `OFFERED`, the card labels) get their `gate` row here, inert until lane A.

| Lane | Items (order) | Files it owns | Size |
|---|---|---|---|
| A gate core | G2 report route and snapshots (M), G3 case and signal filter (M), G4 binding, drift, restart, spool import (M), G5 turns and notes file (M), G6 and the P3 hint (S) | `src/main/gates/**` (new), `src/main/api/routes/gates.ts`, the gate hunks in `src/main/cases/` (`case-decide.ts`, `case-service-helpers.ts`, `signals.ts`), spool import, `startup.ts` wiring | 4.5 |
| B helper and guard | G1 recogniser, `check` hunk, receipts, spool (M), guard lexer and detector pass with parity tests (S), fake CLI: new events, scenarios, Stop block (M) | `src/hook-helper/modes/check.ts`, new `modes/gate.ts`, `envelope.ts`, `src/guard-mod/pr-lexer.ts`, the detector's special for the form, `tooling/fake-claude/**` | 2.5 |
| C levels and settings | W1 blocks, loader, prompt rendering, hook entries, golden files (M), W1 dialog and start input (S), W4 document folder, additional directory, corpus cases (M), W2 config schema 2 and the settings group (M), W3 raise (S) | `building-blocks/workflow-*.md`, `src/main/base-setup/building-blocks.ts`, `settings.ts` and its golden files, `src/main/sessions/session-service.ts`, `src/main/adapter/background-adapter.ts`, `src/main/projects/project-config.ts`, `NewSessionDialog.tsx`, the project settings dialog | 4 |
| D review page | Templates 0.1.0 and README from the direction D exploration (L), parser, checks 1 to 3 and the rebuild (M), review scheme, CSP and navigation hunks (M), Markdown outline, section diff and Markdown view model (M) | `building-blocks/review-page/**`, `src/main/review-page/**` (new), `src/main/review-protocol.ts` (new), `security.ts`, `navigation.ts`, `index.ts` registration | 6 |
| E renderer | Gate card and Short card (S), view history and document view shell (M), rail, notes and drafts (M), Changes mode (S), phase strip, row word, Checks line (S), keys and accessibility (S), e2e specs (M) | `src/renderer/**` except the two dialogs of lane C, `e2e/gate-*.spec.ts`, the drafts store in `src/main/gates/drafts.ts` | 5 |
| F phases and contract | P1 and P2 projection, F1 resets (M), P4 contract block, CI test, run-time check and notices (M) | `src/main/phases/**` (new), `building-blocks/superpowers-contract/**`, `tooling/fixtures/superpowers/**` | 2 |
| G end-of-turn check | S2 helper mode with the runner, budget and fingerprint (M), results route, notices, word rule (M), confirm dialog part (S) | `src/hook-helper/modes/stop-check.ts` (new), `src/main/stop-check/**` (new), `src/main/api/routes/stop-checks.ts` | 2.5 |

Crossings, each a named hunk with its order:

- Lane C owns `settings.ts`: it writes the `UserPromptExpansion` and `stop-check` hook entries from the names of Task 0, so lanes B, F and G never touch that file.
- Lane E reads the view model of lane D and the routes of lane A through the API types of Task 0; its tests use fakes, so it does not wait.
- The stop-check settings group sits in the dialog lane C owns: lane G delivers the component, lane C mounts it in its W2 PR.
- Lane A's `signals.ts` hunk lands after wave 1's lane 1 is merged (it edits the same functions).

Then, in order: **I1** integration and the full e2e loops (M, 1); **I2** the contract run T3 and its record (M, 1); **I3** evidence rows updated from the spike, the `DESIGN.md` section for the review page, `docs/progress.md` (S, 0.5).

Total: 1 + 4.5 + 2.5 + 4 + 6 + 5 + 2 + 2.5 + 2.5 = 30 agent days. With the lanes in parallel the long pole is Task 0, lane D and the integration tasks: about 9.5 days.

### Depends on wave 1

These wave 1 tasks must be merged into `feat/m3-workflow` before the lane named starts:

| Wave 1 task | Needed for |
|---|---|
| Task 0 (shared names: `session-removed`, `beforeRemove`, `direction`, `host`, the context fields) | this slice's Task 0 |
| 1.3 (A2, removing a session closes its cases) | lane A: a gate closes with its session |
| 1.4 (A3, the per-kind signal filter) | lane A: the gate's filter extends it |
| 1.5 to 1.7 (A5, A6, A9: the same functions in `signals.ts` and `case-lifecycle.ts`) | lane A's hunks, to avoid rebasing over them |
| 3.1 (A4, session words follow the open cases) | lanes A and E: "needs you · Spec" |
| 4.3 (D2, `src/shared/links.ts`) | lane A: the report's path walk |
| 4.4 (D3, deny rules and the settings golden file) | lane C: the golden files |
| 4.6 to 4.8 (C3c: the unknown-program hold, `host`, context delivery) | lane B: the report form must pass on every host |
| 4.9 (the project settings dialog and its switch) | lane C: the Workflow group |

Lanes D and F and most of E depend on none of them and can start as soon as this slice's Task 0 is in.

## Calls made by the lead

The ones the user is most likely to want to check:

1. The report is a command that never runs: the hook denies it with a receipt (G1).
2. One case kind `gate` for spec, plan and the short statement; a session at a gate shows "needs you · Spec" in violet (G3).
3. An approval needs the revision's hash and that the user opened that revision; the view works on the app's own snapshot (G2, G4).
4. A document that changes after the report blocks both decisions until the session reports again or the user takes the file as it is (G4).
5. A gate stays open through a stopped session and closes on the user's own terminal turn; such a gate is "answered in the terminal", never green (G3, G6).
6. Notes go to the session as a file plus one typed line; unsent notes live where the session cannot read them (G5, V4).
7. The review page is rebuilt from an allow-list with the app's own styles and shown from its own scheme in a scriptless frame, not through `srcdoc` (V2).
8. A plan report is refused while the spec is open or sent back; nothing else about order is enforced (G2).
9. The execution method is a project setting, so the plan gate needs one click (W2, P4).
10. The end-of-turn check sends a session back at most once per turn and never when a gate waits; a passed check is not green (S2, S3).
11. The Claude Code floor stays 2.1.332 (Constraints).

## Decisions for the user

1. **The end-of-turn check.** Recommended: Orchtopus proposes the project's type check and lint, asks you once per project to confirm the exact command lines, leaves tests off, gives the check 60 seconds, and sends a session back at most once per turn. Alternative: the check is off until you turn it on per project; then nothing runs unasked, and most sessions end their turn unchecked.
2. **A gate without a valid review page.** Recommended: the card opens anyway, on the rendered Markdown, with one line that says why and a button that asks the session to write the page. Alternative: no card until the page passes its checks; you then always read the designed page, but a session that fails at the page keeps you from the spec.
3. **The words.** Recommended: levels "Full: spec, then plan. You approve both.", "Short: the session says in a few lines what it will do. You give one Go.", "None: no gates."; buttons "Approve spec", "Plan Go", "Go" and "Ask for changes". Alternative: one neutral "Approve" on every card.
4. **Documents outside the repository.** Recommended: the folder `Orchtopus-documents` beside the data folder, because a session cannot be allowed to write inside the data folder (W4). Alternative: loosen the data folder's deny rule to a list of protected subfolders; then one folder holds everything, and a subfolder added later is unprotected until someone lists it.

## Done when

1. A Full session on the fake CLI goes through spec card, change request with notes, revision 2 with its changes, approval, plan card and Go, driven by Playwright and by the API script, and the contract run does the same once with the real CLI (C1 to C4).
2. An approval is refused for a revision the user did not open, for an older revision and for a document that changed on disk; the state x route grid covers every gate transition.
3. A report with the app closed gives a card at the next start (C5); a session that waits without a report shows the hint; no scenario leaves a waiting session without a card or a hint.
4. No sequence of events without an app approval shows a green step (property test); a change request resets the steps as F1 says.
5. The hostile page corpus never reaches the frame as written; the frame document has no script and loads nothing; the Markdown fallback shows with its reason.
6. Short and None sessions behave as W1 says; a Short session can be raised; the main switch and the document setting work per project.
7. The end-of-turn check blocks once on a failing command, never with an open gate, skips over budget with a notice, and loads its commands from the data folder.
8. The superpowers contract test passes in CI and the run-time check reports a changed version.
9. The secret sweep finds document text, notes and check output only in the allowed places.
10. The two single-sample results the design rests on (the session ends its turn after the receipt; the Stop block round trip) hold in the contract run on 2.1.332 and on the newest release, or their fallback is in place, with an evidence row; the person-only checks are listed in `docs/progress.md` as not executed.
11. All PRs are merged into `feat/m3-workflow` after the reviews with no open blocking findings; `npm run check` and the e2e are green on `windows-latest`.

## Left to the builder

- Route names, payload shapes, event names and the projection tables, within the capabilities and the "no text in the log" rule.
- The HTML parser, the Markdown renderer, the diff routine and the file watcher.
- The exact wording of the instruction blocks, receipts, card texts and notices within the meanings given; the `ui-reviewer` and the unslop checklist judge the screens.
- The template's markup and styles within the template spec's direction D and the allow-list of V2; the exact allow-list follows the template.
- How the phase strip, the rail and the Changes mode look; key bindings beyond the ones named, in the keymap table.
- Which of `--add-dir` and `additionalDirectories` carries the document folder (C2), and the frame checks of V2 and V6 with their fallbacks.
- The numbers marked **O**, as settings with these defaults.
