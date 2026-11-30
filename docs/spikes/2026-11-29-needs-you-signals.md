# Spike: "needs you" signals and stalled detection in background sessions

- Date: 2026-11-29, about 26 minutes of runs (scenarios ran in parallel) plus setup and analysis. Time box was about 3 hours.
- Claude Code: 2.1.332 (`claude --version`); Windows 11 Pro, build 26300; Node 24.20; node-pty (ConPTY)
- Docs read on 2026-11-29: https://code.claude.com/docs/en/hooks, https://code.claude.com/docs/en/statusline, https://code.claude.com/docs/en/agent-view, https://code.claude.com/docs/en/tools-reference (Bash timeouts). The hooks page was read in parts; the Notification section and the `PermissionDenied` fields come from a summary of the page, not a verbatim read.
- Harness: `spikes/needs-you-signals/` (see its README), built on `spikes/m1-claude-code/` (screen model reused). `claude --bg --settings <file> --model haiku --effort low --permission-mode manual` sessions in `<scratch>\acme-app` (`<scratch>` = `%TEMP%\orchtopus-spike-signals`), one app-owned `claude attach` PTY per session where a scenario attaches. A command hook on 17 events and a `PermissionRequest` http hook to a 127.0.0.1 receiver log every input with a millisecond wall clock. `claude agents --json --all --cwd <acme-app>` was polled back to back; each change is logged with the poll's start (`t0`) and end (`t1`). Exact scenarios: [Runs](#runs).
- 30 background sessions, 508 hook inputs, 837 status line runs, 32 `PermissionRequest` http requests, 571 timed `agents --json` polls (the last 8 minutes; earlier polls were timed only when they showed a change).
- **Observed** means seen in hook inputs, the receiver log, `agents --json`, status line input or the PTY screen. **Docs** means only read in the documentation. **Inferred** means neither.

Confounds:

- The machine ran about 62 `claude.exe` processes during the runs (the user's own sessions and a parallel spike), and up to 8 of this spike's sessions at once. Timings of `agents --json` and of hook arrival include that load. M2 will run in the same kind of environment.
- The sessions loaded the user's own plugins and user-level instructions (as in the M1 spike). No hook of theirs answered for ours.
- Times are wall-clock milliseconds from different processes on one machine. A command hook's `t` is when its Node process started, so it lags the event by Node's start-up time (about 50 to 150 ms, Inferred).

## Summary

| Q | Question | Verdict | Consequence for M2 |
|---|---|---|---|
| 1 | `Notification` in `--bg` sessions | `permission_prompt` (about 6 s after the prompt) and `idle_prompt` (about 60 s after `Stop`) fire, attached or not. No other type seen | Too slow and too coarse for the inbox; use them only as a cross-check. Cards come from `PermissionRequest` |
| 2 | "Claude asked a question" | `AskUserQuestion` arrives as `PreToolUse` and `PermissionRequest` with the full questions and options, and the http hook can answer it. A question in text shows only as `Stop` plus `agents` `blocked / idle` | Question card with options from `PermissionRequest`; text question from `blocked / idle` after `Stop` |
| 3 | Stale `working`, start grace | After a normal `Stop`: `done / idle` 0.6 to 1.0 s later (10 of 10). After Esc and after a `Stop`-hook continuation, `working / idle` stays (9 of 9; 8 of 10). At start, `working` without status for about 1 s and `working / idle` for about 0.7 s (9 of 10 starts) | `status: idle` means "not running"; the turn's end comes from `Stop`. Start grace until the first `UserPromptSubmit`, at most 10 s |
| 4 | Card closing while the http hook waits | Terminal "Yes": `agents` `working / busy` 0.4 to 0.8 s later, `PostToolUse` when the tool ends, and **the held http request stays open until the hook timeout** (600 s, 3 of 3). Esc or "No": the request is closed within 0.14 s, no hook event follows (4 of 4) | Close the card on the closed request or on `agents` leaving `blocked / waiting`, whichever comes first; `PostToolUse` confirms |
| 5 | Long tool call, long model turn | 3-minute tool call: no hook, no status line run, `agents` `working / busy` throughout. `refreshInterval: 5` keeps the status line running every 5 to 6 s. A text turn sends `MessageDisplay` every 2.7 s at most | "Stalled" only while `status: busy`, not inside a tool call's own limit or while a background task runs; `MessageDisplay` is the heartbeat of a model turn |

Not a question in the brief, found on the way: **`claude agents --json` itself takes 0.3 to 4.9 s per call under this load** (median 0.46 s, 6 % of polls over 2 s), and up to 12.2 s in one burst. Polling alone cannot meet the 2 s requirement; hooks must be the primary path.

## Q1. `Notification` hook in background sessions

Settings: one command hook without matcher on `Notification` (all types), from `--settings`.

Observed, 27 `Notification` inputs over 30 sessions (11 `permission_prompt`, 16 `idle_prompt`):

| `notification_type` | `message` | Fires | Delay after the cause | Attached / unattached |
|---|---|---|---|---|
| `permission_prompt` | `Claude needs your permission` | for every permission prompt that stayed open at least 6 s, also for `AskUserQuestion` (11 of 11); not when the prompt was answered within 2.6 s (Esc in Q3, hook allow in Q5, hook answer in Q2) | 6.06 to 7.00 s after the `PermissionRequest` http request (median 6.15 s, n = 11) | both |
| `idle_prompt` | `Claude is waiting for your input` | after a turn ended with `Stop`, also after a question in text; not after an Esc on a permission prompt (0 of 10 within 70 to 75 s) and not while a permission prompt or `AskUserQuestion` waited (4 cases in 3 sessions, 75 to 150 s) | 60.3 to 62.5 s after `Stop` (median 60.7 s, n = 16) | both |

Payload (all keys): `session_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `prompt_id`, `hook_event_name`, `message`, `notification_type`. No `title`, no tool name, no question text.

Not seen: `elicitation_dialog`, `elicitation_url_dialog`, `elicitation_complete`, `elicitation_response`, `agent_needs_input`, `agent_completed`, `auth_success`, `auth_storage_failure`, the `quota_auto_resume_*` types and `plugin_notification`. Docs list all of them as matcher values. The elicitation types belong to MCP elicitation (Docs; no MCP server ran). `AskUserQuestion` gave `permission_prompt`, not `elicitation_dialog` (Observed, 3 of 3 that stayed open).

Docs: `permission_prompt` fires once the prompt "has waited about six seconds"; `idle_prompt` about 60 s after Claude finishes, not during a usage-limit wait or while a background agent runs. Notification hooks "can't block or modify notifications". Both delays match the observations.

For the adapter: `Notification` is too late for cards (6 s against the 2 s requirement) and carries nothing a card needs. It can serve as a cross-check ("permission prompt open for 6 s, but no card": log a mismatch) and as the trigger for an "idle for a minute" reminder, which Orchtopus can also time itself.

## Q2. "Claude asked a question"

### A question in text

Prompt: ask which of two file names the user prefers, in plain text, no tools. Observed in 2 sessions (attached and unattached):

```
UserPromptSubmit → (MessageDisplay ×3) → Stop  last_assistant_message: "Which file name do you prefer … `export-csv.js` or `report-export.js`?"
agents: working / busy → blocked / idle   (0.7 s and 1.8 s after Stop)
Notification idle_prompt                  (60.4 s and 61.1 s after Stop)
```

No `PreToolUse`, no `PermissionRequest`, no `waitingFor`.

Across all 72 `Stop` inputs of the spike, `agents --json` showed `blocked / idle` after 5 of them and `done / idle` after 50 (the rest were continuations or background-task turns, see Q3 and Q5):

| Turn ended with | `blocked / idle` | `done / idle` |
|---|---|---|
| A question (`…?`) | 1 | 0 |
| A question followed by "Reply with `1` or `2`." | 1 | 0 |
| A request to act, no question mark ("Once it is allowed, send the command again …"), 3 times after rejected commands | 3 | 0 |
| A plain answer (`OK3`, `READY`, a story, a result) | 0 | 48 |

So `blocked / idle` is Claude Code's own "the user has to answer or act" classification; it caught a question that a `?` heuristic would miss, and it had no false positive in 48 plain turns (Observed). The M1 spike saw the same state after an API error (network down); this spike did not provoke one. How Claude Code decides it is not documented beyond "blocked means waiting on you" (Docs, agent view).

The question text is in `Stop.last_assistant_message` (Observed). There are no options to read.

### `AskUserQuestion`

Prompt: use the `AskUserQuestion` tool to ask CSV or JSON. Observed in 5 sessions:

```
PreToolUse         tool_name: "AskUserQuestion", tool_use_id, tool_input.questions[]
PermissionRequest  tool_name: "AskUserQuestion", tool_input.questions[]   (0.1 s after PreToolUse; no tool_use_id)
agents             blocked / waiting / waitingFor: "input needed"
Notification       permission_prompt (6 s later, if still open)
```

`tool_input` (Observed, abridged):

```json
{"questions":[{"question":"Should the new export format be CSV or JSON?","header":"Export format",
  "options":[{"label":"CSV (Recommended)","description":"Flat, tabular rows. …"},
             {"label":"JSON","description":"Nested, typed structure. …"}],
  "multiSelect":false}]}
```

The PTY shows the question with the two options, `3. Type something.` and `4. Chat about this`. Enter picks option 1; then `PostToolUse` carries `tool_input.answers` and `tool_response.answers` (`{"Should the new export format be CSV or JSON?":"CSV (Recommended)"}`), and `PostToolBatch` carries `tool_response: "Your questions have been answered: …"`.

**Answered from the hook** (Observed, 2 of 2, attached and with the PTY detached before the question arrived): the receiver answered the `PermissionRequest` with

```json
{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow",
  "updatedInput":{"questions":[…unchanged…],"answers":{"Should the new export format be CSV or JSON?":"JSON"}}}}}
```

`PostToolUse` followed 0.1 s later, and the turn ended with "The new export format will be JSON." Docs describe the same for `PreToolUse` (`permissionDecision: "allow"` plus `updatedInput` with `answers`; "allow" alone is not enough).

For the adapter: an `AskUserQuestion` is a "question from Claude" card with its options, raised by `PermissionRequest` with `tool_name: "AskUserQuestion"`, and answered from the card through the same held http request. "Type something" needs a free-text answer as the label value (Inferred; not tested).

## Q3. Stale `working` and start grace (EV-H9)

All times are `agents --json` poll end (`t1`) minus the hook's `t`; the change itself happened between the previous poll's start and this poll's end.

| Case | Samples | What `agents --json` showed | Time |
|---|---|---|---|
| Normal turn end (`Stop`, `stop_hook_active: false`) | 10 (one attached session) | `done / idle` | 0.60 to 0.99 s after `Stop` (median 0.70 s); the poll that saw it started 0.16 to 0.50 s after `Stop` |
| Esc on a permission prompt | 9 valid (`q3-esc2`, 4 sessions) | `working / idle`, stayed for the 75 s watched; **no hook event at all** (no `Stop`, no `PostToolUseFailure`, no `PermissionDenied`, no `Notification`) | 0.52 to 2.06 s after Esc (median 0.75 s); one sample 13.7 s because two polls took 10 and 12 s |
| Esc, earlier runs | 4 (`q4`, `q1-attached`) | same; once `blocked / idle` for 2.6 s first | 0.4 to 3.9 s |
| Turn continued by a `Stop` hook (exit 2 once, then `stop_hook_active: true`) | 10 (one session) | 8 of 10: `working / idle`, stayed for the 45 s watched. 2 of 10: `done / idle` | `working / idle` 0.38 to 5.12 s after the second `Stop` (median 0.7 s); `done / idle` 0.56 and 0.81 s |
| Process start, unattached, prompt as argument | 10 fresh sessions | see below | |

Start, 10 samples, times after the `claude --bg` call started:

| Moment | Min | Median | Max |
|---|---|---|---|
| `claude --bg` returns with the id | 0.86 s | 1.02 s | 1.37 s |
| first `agents` entry: `working`, no `status`, no `pid` | 0.65 s | 0.93 s | 1.08 s |
| `SessionStart` hook | 1.85 s | 2.24 s | 2.73 s |
| `working / idle` (seen in 9 of 10, for 0.62 to 1.13 s, median 0.69 s) | 2.08 s | 2.79 s | 3.13 s |
| `UserPromptSubmit` hook | 2.86 s | 3.32 s | 4.19 s |
| `working / busy` | 2.66 s | 3.26 s | 4.09 s |
| `Stop`, then `done / idle` | 5.75 / 6.73 s | | 7.91 / 8.61 s |

The screen after Esc reads `Interrupted · What should Claude do instead?` (Observed). The status line does not run after Esc. Docs: `Stop` "does not run if the stoppage occurred due to a user interrupt"; `PostToolUseFailure` does not fire for permission denials or cancellation.

Other `agents` facts seen:

- `UserPromptSubmit` to `working / busy`: median 0.34 s, max 5.3 s (n = 81, load).
- `PermissionRequest` to `blocked / waiting / permission prompt`: median 0.46 s, max 6.1 s (n = 25).
- With a background task still running after `Stop` (Q5), `agents` stayed `working / busy` for 190 s until the follow-up turn ended.

For the adapter: `state: working` is stale after Esc and after a `Stop`-hook continuation, as M1 found; `status` is not. Use `status` for "is a turn running", and the hooks for why it stopped.

## Q4. Card closing while the `PermissionRequest` http hook waits

Setup: the receiver held every `PermissionRequest` of one attached session (policy `hold`, never answers); the terminal prompt appeared as usual. After 8 s the PTY answered.

| Answer in the terminal | Samples | Receiver | Hook events that followed | `agents` |
|---|---|---|---|---|
| Enter (option 1, "Yes") | 3 | **request stays open**; closed by Claude Code at 599.9 s (the hook's `timeout: 600`), 3 of 3 | `PostToolUse` 0.57 to 0.69 s after the key, `PostToolBatch`, `MessageDisplay`, `Stop` | `working / busy` 0.36 to 0.83 s after the key (3 of 3), then `done / idle` |
| Esc | 3 | `client-closed` 55 to 136 ms after the key | none | `working / idle` (stale, Q3) |
| "No" (option 4: three times down, Enter) | 1 | `client-closed` about 30 ms after Enter | none | `working / idle` |

`PostToolUse` has `tool_use_id`; `PermissionRequest` has none but shares `prompt_id`, `tool_name` and `tool_input` with the `PreToolUse` 0.07 to 1.8 s before it (median 0.12 s, n = 28), which has the `tool_use_id` (Observed). No `PermissionDenied` (Docs: only for auto-mode classifier denials) and no `PostToolUseFailure` fired. Not tested: the hook answering after the terminal already answered.

For the adapter: a card closes on the first of these signals. Whichever arrives first wins; later ones only confirm:

1. our own answer (we sent the decision),
2. the held request closed by Claude Code (terminal Esc or "No"; label "answered in the terminal: not allowed"; 0.03 to 0.14 s),
3. `agents --json` leaving `blocked / waiting`: to `working / busy` means "allowed in the terminal" (0.36 to 0.83 s after the key here; up to about 5 s when a poll is slow); to `status: idle` means "not allowed",
4. `PostToolUse` with the `tool_use_id` of the `PreToolUse` that preceded the request (terminal "Yes"). It fires only when the tool finishes: 0.6 s for these short commands, but for a 3-minute command (Q5) it would keep the card open for minutes. It is a confirmation, not the closing signal,
5. a later `UserPromptSubmit` or `Stop` of the same session (fallback).

When the card closes by 3 or 4, the receiver must end the still-open request at once, or each "Yes" in the terminal leaves one connection open for up to 600 s. End it with an empty 200 (no decision): whether a decision sent after the terminal answered has any effect was not tested (Inferred).

## Q5. Long tool call and long model turn

Prompt: run `node -e "setTimeout(()=>console.log('ORCH_TIMER_DONE'),180000)"` in the foreground with the Bash `timeout` parameter 300000, then a text-only story of about 2500 words. The receiver allowed the permission prompt. One session per settings variant, attached.

| Phase | Settings | Events in the phase | Longest gap |
|---|---|---|---|
| 3-minute tool call | `base` (no `refreshInterval`) | `PreToolUse`, `PermissionRequest`, then nothing until `PostToolUse` | 181.0 s without any hook or status line run; `agents` `working / busy` throughout |
| 3-minute tool call | `refresh` (`refreshInterval: 5`) | status line every 5 to 6 s (41 runs) | 6.1 s (status line); 180.8 s between hooks |
| Text turn, 39 s | `base` | 64 `MessageDisplay`, 3 status line runs | 2.7 s (from `UserPromptSubmit` to the first `MessageDisplay`) |
| Text turn | `refresh` | 37 `MessageDisplay`, 17 status line runs | 5.1 s (status line); 2.0 s between hooks |

`MessageDisplay` (Observed, a hook event M1 did not log): `turn_id`, `message_id`, `index`, `final`, `delta` (the streamed text chunk). It fired for every assistant text, also in one-word replies.

Without the `timeout` parameter (`q5b`, `refresh` settings): the call ended after 120 s (`PostToolUse.tool_response`: `"timedOutAfterMs":120000,"backgroundTaskId":"bmcp90ma4"`), the turn ended with `Stop.background_tasks: [{"id":"bmcp90ma4","type":"shell","status":"running",…}]`, and `agents` stayed `working / busy`. When the timer ended (57.5 s later), a `UserPromptSubmit` with a `<task-notification>` prompt started a new turn; after its `Stop` (`background_tasks: []`) `agents` went to `done / idle`. Docs: default Bash timeout 2 min, ceiling 10 min, "a foreground command that hits its timeout moves to the background".

A reasoning-heavy turn at `--effort high` (one deviation from haiku/low, to look for a silent thinking phase) answered in 6 s; no long thinking phase was produced.

For the adapter: a session is not stalled while a tool call runs within its own limit (`PreToolUse` without its `PostToolUse`) or a background task runs (`Stop.background_tasks` with `status: "running"`), even with no event for minutes. During a model turn `MessageDisplay` arrives every few seconds. The status line keeps running during a tool call only with `refreshInterval`; that proves the CLI process is alive, not that the tool makes progress.

## Recommended state rules for M2

Signals by reason (all Observed unless marked):

| Inbox reason | Raise on | Visible after the cause | Close on |
|---|---|---|---|
| Permission | `PermissionRequest` http hook, `tool_name` not `AskUserQuestion` | 0.07 to 1.8 s after `PreToolUse` (median 0.12 s) | Q4 list, first signal wins: our answer, request closed by Claude Code, `agents` leaving `blocked / waiting`, `PostToolUse` (same `tool_use_id`), later `UserPromptSubmit` / `Stop` |
| Question from Claude (tool) | `PermissionRequest` with `tool_name: "AskUserQuestion"`; show `questions[].question`, `options[].label` and `description` | same | the Q4 list; here `PostToolUse` (with `answers`) comes 0.1 to 0.2 s after the answer |
| Question from Claude (text) | `Stop` (`stop_hook_active` false, `background_tasks` empty), then `agents` `blocked / idle`; text from `last_assistant_message` | 0.7 to 2.4 s after `Stop` (agents poll) | next `UserPromptSubmit` |
| Interrupted by the user | permission card closed by Claude Code (Esc / No) and no `PostToolUse`; backup: `agents` `working / idle` with no `Stop` since the last `UserPromptSubmit` | 0.06 to 0.14 s (closed request); 0.5 to 2 s (agents) | next `UserPromptSubmit` |
| Done | `Stop` with empty `background_tasks` and no continuation from our own `Stop` hook | at once | next `UserPromptSubmit` |
| Waiting for a background task (not "needs you") | `Stop` with a `running` entry in `background_tasks` | at once | `UserPromptSubmit` with `<task-notification>`, then `Stop` with empty `background_tasks` |
| Probably stalled | see rule 6 | | any hook event, or `status` leaving `busy` |

State rules:

1. Hooks are the primary path; `agents --json` reconciles. Every hook updates the session at once; `agents --json` fills gaps (a missed hook, the app restarted) and supplies `blocked / idle`.
2. A turn runs from `UserPromptSubmit` to `Stop`, or until `status` becomes `idle` without a `Stop` (Esc, rule 4). When our own `Stop` hook continues the turn (D4), the turn ends at the `Stop` with `stop_hook_active: true`, whatever `agents` says.
3. `status` from `agents --json` decides "busy or not"; `state: working` with `status: idle` is not "working". Exception: start grace (rule 5).
4. Esc leaves no hook trace. A session with `status: idle`, no `Stop` since its last `UserPromptSubmit` and no open card is "interrupted" (show it as idle with that label, not as working). `status` becoming `idle` without a `Stop` also closes any open tool call of that turn; no `PostToolUse` will come.
5. Start grace: from the `claude --bg` call until the first `UserPromptSubmit` (or `Stop`), show "starting", whatever `agents` says. Upper bound 10 s; after that, without `SessionStart`, show "did not start" (red, with label).
6. Probably stalled: `status: busy` in `agents --json` (only this; an interrupted session is idle and never stalled), **and** no hook event (including `MessageDisplay`) for the stalled threshold (concept default 10 min), **and** no `running` background task. While a tool call is open, the threshold counts from the end of the call's own limit, not from its `PreToolUse`: for Bash `tool_input.timeout` if set, else 120 s (Docs: default 2 min, ceiling 10 min). Other tools have no limit in the docs; for them the threshold counts from `PreToolUse` (Inferred).

Timing constants, each with its measurement:

| Constant | Value | Measurement |
|---|---|---|
| Card latency budget | 2 s (N2) | `PermissionRequest` 0.12 s median, 1.8 s max after `PreToolUse` |
| Agents poll | back to back, one at a time, no fixed interval | one call takes 0.30 to 4.94 s (median 0.46 s, 6 % over 2 s, n = 571), once 12.2 s; EV-H9's "every 1 s" holds only while a call is faster than 1 s |
| Stale after `Stop` | none; use rule 2 and 3 | `done / idle` 0.6 to 1.0 s after `Stop` in 10 of 10; never after Esc (9 of 9) and in 2 of 10 after a continuation |
| Start grace | until first `UserPromptSubmit`, at most 10 s | `UserPromptSubmit` 2.9 to 4.2 s after the call; `working / idle` before it in 9 of 10 starts, for 0.6 to 1.1 s |
| Stalled threshold | 10 min (concept default), counted as in rule 6 | 3-minute tool call: 181 s without any event; text turn: `MessageDisplay` gap at most 2.7 s |
| Bash call limit | `tool_input.timeout`, else 120 s | moved to background at 120.0 s (`timedOutAfterMs: 120000`) |
| `Notification` cross-check | `permission_prompt` 6 s, `idle_prompt` 60 s | 6.06 to 7.00 s (n = 11); 60.3 to 62.5 s (n = 16) |
| Held http request after a terminal "Yes" | end it (empty 200) when the card closes: `agents` leaving `blocked / waiting` or `PostToolUse` | otherwise open until the hook timeout, 599.9 s (3 of 3); `agents` showed `working / busy` 0.36 to 0.83 s after the key |

The activity window of 3 s from status line runs (EV-H9) breaks with `refreshInterval`: the status line then runs every few seconds while idle too. Keep `refreshInterval` unset, or drop the status line from the activity rule (Inferred from the `refresh` runs, which logged status line runs while idle).

## Surprises

1. A terminal "Yes" does not cancel the held `PermissionRequest` http hook; the request stays open for the full hook timeout (Q4). Esc and "No" cancel it at once.
2. `AskUserQuestion` goes through `PermissionRequest`, with the full questions, and can be answered from the hook (Q2).
3. Esc on a permission prompt fires no hook at all, not even `idle_prompt` a minute later (Q3).
4. `claude agents --json` takes up to 5 s per call under load, once 12 s.
5. `MessageDisplay` streams every chunk of assistant text to hooks, a usable heartbeat for model turns.
6. `blocked / idle` matched every turn that asked the user to answer or act, including one with no question mark, and no plain turn.
7. After repeated rejections, Haiku stopped calling Bash and asked the user to allow it instead (the first `q3-esc` run; its samples were replaced by `q3-esc2`).

## Not covered

- MCP elicitation (`Elicitation` hook, `elicitation_*` notifications): no MCP server ran.
- `agent_needs_input`, `agent_completed` and the other notification types never fired; what triggers them is not documented beyond their names.
- Auto mode: all runs were manual mode. Whether `AskUserQuestion` goes through `PermissionRequest` in auto mode is untested.
- The hook answering a permission after the terminal answered it; a "Type something" free-text answer to `AskUserQuestion` from the hook; `multiSelect` questions.
- A long silent thinking phase and a hung API stream (no case produced one); an API error (`blocked / idle` per M1).
- Subagents (`SubagentStart`, `SubagentStop`) during a long turn; `PostToolUseFailure` for a failing tool.
- Load was not controlled; the `agents --json` latency is for this machine with about 62 `claude.exe` processes.
- Sonnet and Opus sessions; all probes ran on Haiku 5.5 (one at effort high).

## Evidence entries to add

Added to `docs/evidence/claude-code-setup.md` as EV-H9 (updated) and EV-H15 to EV-H18.

Proposed for `docs/evidence/claude-code-setup.md` (the lead merges them):

| Id | Decision | Source | Level | Checked |
|---|---|---|---|---|
| EV-H9 (update) | **State detection timings for M2, measured.** Poll `agents --json` back to back, one call at a time (a call takes 0.3 to 4.9 s, median 0.46 s, once 12 s); hooks are the primary path because polling cannot keep the 2 s requirement under load. No stale-after-`Stop` timer: the turn ends at `Stop`, and `status: idle` means not running (`working / idle` stays after Esc and after a `Stop`-hook continuation). Start grace until the first `UserPromptSubmit`, at most 10 s (observed 2.9 to 4.2 s). | spike `docs/spikes/2026-11-29-needs-you-signals.md` (Q3) | M-O | 2026-11-29 |
| EV-H15 | **Cards come from the `PermissionRequest` http hook, not from `Notification`.** `PermissionRequest` arrives 0.12 s (median) after `PreToolUse`; `Notification` `permission_prompt` only after 6 s and without the tool. | spike (Q1, Q4); hooks page | M-O, D | 2026-11-29 |
| EV-H16 | **`AskUserQuestion` is a question card with options and can be answered from it:** `PermissionRequest` with `tool_name: "AskUserQuestion"` carries `questions[]`; `decision.behavior: "allow"` with `updatedInput.answers` answers it. A question in text shows as `Stop` plus `agents` `blocked / idle`. | spike (Q2); hooks page | M-O, D | 2026-11-29 |
| EV-H17 | **A card closes on the first of: our answer, the held request closed by Claude Code (terminal Esc or No), `agents --json` leaving `blocked / waiting` (terminal Yes: `working / busy` within 0.4 to 0.8 s), `PostToolUse` of the same `tool_use_id` (only when the tool finishes, so a confirmation).** A terminal "Yes" leaves the held request open until the hook timeout, so Orchtopus ends it when the card closes. | spike (Q4, Q5) | M-O | 2026-11-29 |
| EV-H18 | **Stalled = `status: busy`, no hook event (`MessageDisplay` included) for 10 min, no running background task;** while a Bash call is open, the 10 min count from the end of its own timeout (default 120 s); `status` becoming `idle` without a `Stop` (Esc) ends the open call and the turn. No `refreshInterval` on the status line (it breaks the activity window). | spike (Q3, Q5); tools reference | M-O, D | 2026-11-29 |

## Runs

All runs on 2026-11-29 between 14:07 and 14:33 UTC, `node scenarios.mjs <name>` with `receiver.mjs` and `watch.mjs` running. Policies were keyed per session, so scenarios ran in parallel.

| Scenario | Sessions | Samples | Notes |
|---|---|---|---|
| smoke test | 1 | 1 turn | hooks, status line, `agents` |
| `q1-unattached` | 4 | permission, text question, `AskUserQuestion`, plain turn; 150 s unattached | |
| `q1-attached` | 1 | permission (75 s, then Esc), text question (75 s), `AskUserQuestion` (75 s, then Enter) | |
| `q3-stop` | 1 | 10 turns | |
| `q3-esc` | 1 | 10 Escs, partly invalid | the model stopped calling Bash after a few rejections; replaced by `q3-esc2` |
| `q3-esc2` | 4 | 9 valid Escs (1 prompt got no Bash call) | Esc only after the `PermissionRequest` hook fired; fresh session every 3 samples |
| `q3-stoponce` | 1 | 10 continued turns | |
| `q3-start` | 10 | 10 starts | each session stopped and removed right after its sample |
| `q4` | 1 | 3 Enter, 3 Esc, 1 "No" | receiver held every request |
| `q5 --settings base`, `q5 --settings refresh` | 2 | 3-minute tool call and a text turn each | |
| `q5b` | 2 | tool call without `timeout`; one turn at `--effort high` | |
| `q2-answer` | 2 | `AskUserQuestion` answered by the hook, attached and detached | |

Session ids, the merged timeline of any session (`node timeline.mjs <id>`) and the summary numbers (`node analyze.mjs`) come from the logs in `<scratch>\logs`.

## Cleanup

- `node cleanup.mjs` stopped and removed the 20 sessions still listed; the 10 `q3-start` sessions had been removed during their run. Afterwards `claude agents --json --all --cwd <scratch>\acme-app` listed no background session.
- Only sessions from this harness's `started.jsonl` were touched; `spikes/m1-claude-code/cleanup.mjs` was not run.
- Left on the machine: the scratch folder with its logs, and the workspace trust for `<scratch>\acme-app` in `~/.claude.json` (accepted once by `trust.mjs`). No other user setting changed: no `/model` or other settings-writing command was sent, nothing was installed.
