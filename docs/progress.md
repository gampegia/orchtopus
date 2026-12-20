# Progress

The current plan's task status outranks this file.

Last update: 2026-12-20 (M3 wave 2 slice A: lane D tasks D1 and D3 merged into `feat/m3-workflow`, PRs 80 and 81; D2, D4 and D5 built and reviewed, held for Task 0; pre-flight of all other lanes done; Task 0 waits for wave 1; lead: Fable 5.2)

## Goal

Orchtopus: a Windows desktop app (Electron, TypeScript) that runs and supervises several Claude Code sessions across projects with a gated workflow. Requirements: `docs/handover/docs/concept.md`. Build plan: `docs/handover/docs/IMPLEMENTATION-GUIDE.md`.

## State

- M0 tooling and M1 walking skeleton are merged. Their history is in [`progress-archive.md`](progress-archive.md): what was built, versions, the M1 spike and the Claude Code internals findings.
- M2 preparation is merged (below).
- M2 brainstorming, spec and plan are merged (PR 29, below). The user approved spec and plan on 2026-12-01.
- M2 implementation: Tasks 2 to 22 and the F1 fix are merged into `feat/m2-needs-you` (PRs 38 to 73, below). Task 23, the contract run with the real CLI, is recorded in `docs/spikes/2026-11-30-m2-contract-run.md`; the checks only a person can do are listed under Next.
- M2 is merged into `main` (PR 75, merge commit 143b51a, 2026-12-14).
- M3 runs in two waves (user decision 2026-12-14) on the integration branch `feat/m3-workflow`. Wave 1 fixes the needs-you defects and closes the hard-block set: spec `docs/specs/2026-12-14-m3-wave1-needs-you-fixes-design.md`, plan `docs/plans/2026-12-14-m3-wave1-needs-you-fixes.md`, both approved by the user on 2026-12-14. Implementation has not started. Wave 2 (workflow: phases, gates, spec and plan view, side chat, advisor, Stop hook check) gets its own brainstorming and spec.
- The M1 fix wave is merged (below): every item of its spec is fixed with a test or moved to `docs/backlog.md` ("M1 fix wave leftovers") with a reason.

## Milestone history

M0 and M1: see [`progress-archive.md`](progress-archive.md).

### M3 wave 2 slice A implementation (from 2026-12-17, on `feat/m3-workflow`)
Plan `docs/plans/2026-12-15-m3-wave2a-gate-loop.md`. superpowers 7.0.2 (subagent-driven development, worktrees, two-stage review). The lead's ledger with every ruling is `.superpowers/sdd/m3w2a/progress.md` in the worktree `.claude/worktrees/m3w2a-lead` (git-ignored).
- Merged: D1 (PR 80), the spec review page template 0.1.0, its contract loader and the README a session follows; D3 (PR 81), the plan template 0.1.0, its fixtures, the README's plan section and one shared contract scan for both templates.
- Built and reviewed, not pushed: D2, the review worker (parse, allow-list, rebuild, structure check, engine with limits), branch `feat/m3w2a-page-d2` in the worktree `.claude/worktrees/m3w2a-d2`. It was built against local stand-ins of the Task 0 files, which lie untracked in that worktree and are never committed. It merges after Task 0b and wave 1's 4.5. Before its push: delete the stand-ins, rebase on 0b, make the lock file anew with `npm install`, `npm run check`, `npm run build && npm run e2e`, privacy review of the whole diff.
- Built and reviewed, not pushed: D4 (units and coverage) on `feat/m3w2a-page-d4`, stacked on D2 in the same worktree; D5 (Markdown model, section list, section diff) on `feat/m3w2a-page-d5`, stacked on D4 in the worktree `.claude/worktrees/m3w2a-d5`. Both are held like D2 and use the same stand-ins. `npm run check` passed on each head. D6 starts after 0b. Lane D has nothing left to build before Task 0.
- Blocked: Task 0a needs wave 1's tasks 0, 1.1 to 1.4, 1.6, 1.8, 2.2, 2.3 and 3.1 to 3.3 on `feat/m3-workflow`. On 2026-12-20 only wave 1's Task 0 (PR 82) and the frozen noise sets (PR 84) were merged; the others were not (checked with the plan's `git grep` lines). Every lane except D waits for Task 0.
- Pre-flight scans of Task 0 and of every other lane are done (2026-12-20): 153 findings, 18 blocking, most of them the missing wave 1 code. The files are `preflight-*.md` beside the ledger; the lead's rulings 13 to 33 in the ledger settle the errors in the plan's text and go into the briefs. Wave 1 tasks the plan's Preconditions table does not list but the text needs: 1.5, 1.7 and 2.1 for Task 0 and lane A (plan line 295 wins over the table); 3.2, 3.3 and 4.4 to 4.10 for lanes B and C.
- D5 changed the design after its code review: every `build` makes a compact section digest per revision, the engine caches digests by the hash of the normalised text, and a `digest` job fills a miss. `build` with a base parses one text and `changes` parses none (8 ms on this repo's 529 KB plan with both digests cached). The diff has a work budget; past it a section answers `too-large`. A timeout names the view through a view-level `limit` field, never the page; every consumer checks `limit === null` before it trusts the page facts. Task 0 must take `ViewLimit`, `ReviewViewModel.limit` and `SectionDigest`.
- Rules added after the D4 review: a `.task-flag` in a task without `data-need-ref` holds no claim, part or text (the template hides it); the spec template's `.flow` scrolls sideways instead of cutting wide content off; the Markdown view shows a lone CR as the marker `⟨U+000D⟩`.
- Open for the user at I3 at the latest: one parse of a 1 MiB Markdown takes 1.4 to 2 s depending on the machine, against the 2 s job limit. At the cap a job can time out into the safe fallback (text readable, nothing shown as checked). Keep it, lower the cap or raise the limit.
- Rules added after the D2 reviews, beyond the plan's text: a closed step holds exactly one `summary` and one `pre[data-step-source]`, sits inside a task and holds no claim, part or loose text; every fixed section needs an `h2` child; "Done when" counts only the `li` children of the section's `ol.done-list`; the revision never uses the Markdown parser, and the card title comes from a bounded line scan; the rebuild shows hidden characters as markers in all text.
- For the Task 0 brief: `ReviewJobError` needs the constructor `(code)`, which the plan's text does not give; `Fingerprint.lines` counts a trailing empty line (A4's 15-line cap must know). For D5: one title function for card and view. For D6: a rebuilt page full of control characters grows to about 12 times its size.
- Measured: the `check` job on 1 MiB of real Markdown takes 1.4 to 1.6 s against the 2 s job limit.
- Backlog candidates: `showHidden` does not know U+2800, U+17B4 and U+17B5; plain right-to-left letters reorder a command line without a hidden character; markers for no-break spaces and emoji variation selectors may read badly in real pages.
Agents: implementer Opus (medium for D1 and D3, high for D2 and D4); code-reviewer Opus (medium, high for D2); security-reviewer Opus (high); spec-reviewer, ui-reviewer and privacy-reviewer Sonnet. Lead: Fable 5.2.

### M3 wave 1 brainstorming, spec and plan (2026-12-14, merged into `feat/m3-workflow`: PRs 76 and 77)
superpowers 7.0.2 (brainstorming, writing-plans). Scope: the M2 carry-over items, each verified against the code first (two read-only checks; 13 confirmed, 2 partly, 1 outside the threat model), plus the rest of the hard-block set.
- User decisions (2026-12-14): two waves, fix wave first; force push stays a hold (pick 1 of 2026-11-30 confirmed); unknown programs and inline code are held by default, with a per-project switch; the trust action is in, with the 1 s hold; computed text around a PR command stays a hold.
- Spec: red-team read twice (round 1: 12 blocking, 13 other; round 2: 3 blocking, 3 other), all applied. Plan: red-team read twice (11 blocking, 11 other; 2 blocking, 3 other), all applied. The plan red-team amended the approved spec in six marked places (listed in the plan header); the user approved them with the plan.
- Plan: 23 tasks (Task 0, 21 tasks in lanes 1 to 5, Task W), about 29 agent days, long pole about 17.5 (lane 4, the detector).
- Rejected on purpose: measuring detector noise on the user's Claude Code transcripts (private data, an internal format). A blind-authored frozen command set and a held-out set replace it.
Agents: carry-over checks, spec, plan and red-team reviews Opus (high); privacy reviews and review pages Sonnet. Lead: Fable 5.2.

### M2 implementation and contract run (2026-12-01 to 2026-12-13, on `feat/m2-needs-you`: PRs 38 to 73)
Plan `docs/plans/2026-11-30-m2-needs-you.md`. superpowers 7.0.2 (subagent-driven development, worktrees, two-stage review). One session per task under a lead.
- Lanes A to E (Tasks 2 to 19) as planned, then integration: 20a detector and guard on the case service (PR 66), 20b child processes through the registry (PR 64), 20c startup and session start (PR 67), 20d renderer on the case stream (PR 65), 21 e2e flows and `bench:hook` (PR 68).
- Task 22 (PR 69, adversarial detector rounds 1 to 4) was merged although the plan's stop rule was never met: each round still found about 50, 44, 47 and 46 silent pass-throughs, with no convergence. Proposal for M3: hold unknown command forms by default instead of chasing forms one by one.
- PR 70: a late auto-block denial is counted, and the e2e flake of the sweep token control is fixed (part (b) is left over).
- Task 23 contract run (2026-12-13, Claude Code 2.1.332; the docs read for it describe 2.1.346): run by an operator agent without the user at the screen, decisions through the local API, terminal answers through the app's terminal stream or a `claude attach` of its own. Pass: steps 1, 3 to 8, 13 (with the user), 14, 16, X1, X2; step 2 on the event path (0.29 to 0.52 s); step 15 as far as an agent can prove it (toast sent and recorded with the window unfocused, twice; the banner on screen is unproven). Fail: step 9 PTY delivery (F7). Not reached: 10 (the classifier allowed the upload), 11 (no live stall with default times). Not executed (need the user, or would weaken a safety setting): 12 part 4 with K6, 17 (T3), 18, X3, and the Do Not Disturb part of 15.
- PR 71 fixed the contract-run findings F7 and F6 and part of F5. Findings and their status are in the record ("Findings").
- PR 73 (merged as 238437a) fixed F1: session start median 34.2 s to 12.2 s to terminal ready (real CLI 2.1.332, 3 starts each, base `local`), through a validate cache keyed by path and content hash, a worktree-only second mod check, and at most 4 parallel `claude` calls. Cancel now works during a start and leaves no session, worktree or branch behind (a branch is deleted only if this start created it and it has no commit). Known limits: Cancel waits for a running `claude` or git call, up to 15 s; a Cancel that reaches the server before the start request gets 404 and the start continues.
- New evidence: EV-H21 to H24, EV-I22 to I25, EV-N8. The chain-check fixture `debug-chain-ok.txt` is now a trimmed real 2.1.332 log.
Agents: lead Fable 5.2; implementer Opus (medium; high for hard or long tasks); code-reviewer and security-reviewer Opus (high); spec-reviewer, ui-reviewer and privacy-reviewer Sonnet; mechanical work Sonnet (medium); contract-run operator Opus.
- Session rules (PR 61, 2026-12-07, state of the branch then: head f01f9fc, Tasks 2 to 5b, 7 to 18, the tar fix, test windows off screen and the inputs for Tasks 20 to 23 merged): one Claude session per task, supervised by a top lead that hands off instead of compacting (rules in `CLAUDE.md`, "Sessions and context"). Gotcha: a turn started by another session's message cannot start new sessions, so successors are pre-started in a user-driven turn.

### M2 preparation (2026-11-29 to 2026-11-30, merged: PRs 20 to 26)
Handoff: `docs/specs/2026-11-30-m2-prep-decisions.md` (scope, inputs, approach, decisions). Evidence: `docs/evidence/claude-code-setup.md` (EV-H9 to H19, EV-I3/I4, EV-I9 to I19, EV-N1 to N7).
- Docs check (PR 20): Claude Code 2.1.332 is the newest release. New for M2: `PreSkillShellCommand` (deny only), `tool.judge` / `tool.run`, mods Claude writes in `~/.claude/dev-mods/` load without asking in auto mode, auto mode pause 3/20 fixed, `disableBypassPermissionsMode` from any scope, `AskUserQuestion` answerable by a hook.
- Toasts (PR 21): Electron `Notification` with `toastXml` launch string and `handleActivation`; AUMID plus activator CLSID; Electron writes a Start Menu shortcut and an HKCU key.
- Dangerous commands (PR 22): unbash plus tree-sitter-powershell plus a cmd splitter; unreadable text gets the hold. Evasions keep turning up, so the M2 plan needs an adversarial test round.
- Classifier (PR 23): `PermissionDenied` carries `tool_use_id`; `retry: true` is only a hint; `PermissionRequest` fires in auto mode for ask rules.
- Signals (PR 24): hooks are the main state path (`agents --json` takes 0.3 to 4.9 s); Esc fires no hook; stalled = busy, no hook event for 10 min, no background task; a card closes on the first of: closed request, agents leaving blocked/waiting, PostToolUse.
- Mods (PR 25): an Orchtopus guard mod loaded first with `--plugin-dir` holds the hold and the PR block against users' deciding mods (observed); decisions are signed with a key that exists only in app memory; `prependPlugins` in user settings was not tested.
- User decision 2026-11-30: approach A (hooks as the base, guard mod in front of users' mods) and picks 1 to 12, see the handoff file.
Agents: docs check and research Opus (high); fact checks, evidence fold-in and spec review Sonnet; reviews code-reviewer and security-reviewer Opus (high); privacy-reviewer Sonnet. Six side sessions (Opus) ran the spikes and research. Lead: Opus 5.5 high.
Next: a fresh lead session runs the M2 brainstorming from the handoff file, then the spec (HTML review page) and the plan with parallel lanes. M2 tests from the spikes: order with an installed marketplace mod (needs one user-scope install, ask first), `--plugin-dir` reload on file change, `--bg` with the bypass lock.


### M1 fix wave (2026-11-30 to 2026-12-01, merged: PRs 30 to 33)
Spec `docs/specs/2026-11-30-m1-fix-wave-design.md`, plan `docs/plans/2026-11-30-m1-fix-wave.md`. Four lanes in parallel, each its own worktree and PR. superpowers 7.0.2 (subagent-driven development).
- Lane B launch and env (PR 30): `claude.exe` found in-process (`findExeOnPath`); `cleanEnv` drops a named list instead of all `CLAUDE_CODE_*`; first prompt capped at 16,000 UTF-16 units, command line at 32,000.
- Lane D repo tooling (PR 31): native install scripts denied; pin tests for agent files, evidence ids and the commands table; pre-push gate (gitleaks on exactly the pushed commits, optional private-names list).
- Lane C hooks and sessions (PR 32): launcher fails closed; `disableAllHooks: false` and hook-off env overrides in `--settings`; atomic writes; the stored session id follows `/clear`.
- Lane A git and worktrees (PR 33): git call posture and exit-code names; safe remove with a removal marker; repair of a killed `worktree add`; ask before deleting ignored files; Vitest `unit` and `process` projects.
Agents: implementer Opus (medium; A2 high) for A1 to A5, B1, B2, C1, C4 and the lane A integration; implementer Sonnet (medium; D3 high) for A6, B3, C2, C3, D1, D2, D3. spec-reviewer, ui-reviewer and privacy-reviewer Sonnet; code-reviewer and security-reviewer Opus (high), Sonnet for scoped re-reviews of small fix rounds and for C3 and D2. Lead: Opus 5.5 high.

### M2 brainstorming, spec and plan (2026-11-30 to 2026-12-01, merged: PR 29)
Spec `docs/specs/2026-11-30-m2-needs-you-design.md`, plan `docs/plans/2026-11-30-m2-needs-you.md`, spike results `docs/spikes/2026-11-30-m2-open-tests.md` (scripts in `spikes/m2-open-tests/`). superpowers 7.0.2 (brainstorming, writing-plans).
- Threat model (user confirmed): protects against accidents and normal Claude tool use, not against a hostile process of the same user. Only the UI decides; when the app is down, deny or park.
- Spec: one decision core (case model with one transition table, signed answers with an in-memory Ed25519 key, one-use releases), hooks plus the guard mod plus generated settings, the danger detector with rules as data, cards, inbox and private toasts, hardening (per-session hook tokens, state folder `%APPDATA%\Orchtopus\` apart from the data folder, one redaction helper, one git runner).
- Deviation from pick 10 (user approved): "Allow once" on an auto-mode block only sends the session a message with command and risk; no one-time release, because the classifier judges every retry again. The contract run checks whether a PreToolUse allow skips the classifier; if yes, the release becomes a backlog item.
- Minimum Claude Code 2.1.332 for M2 sessions (EV-H10 updated); older versions are refused with the reason and the update command.
- Spike T1 passed: a `--plugin-dir` mod runs before an installed marketplace mod (the test mod is uninstalled again; user settings unchanged). T2: without `CLAUDE_CODE_PLUGIN_DIR_WATCH=0` a `--plugin-dir` mod reloads when its files change; generated settings set it. T3 (`--bg` with the bypass lock) did not run: accepting the bypass disclaimer is the user's step, so it moved to the manual contract run.
- Reviews: spec red-team twice (code-reviewer), plan red-team once; all blocking findings fixed. Privacy review clean.
Plan: 29 tasks. Tasks 1 and 2 first (Task 2 owns every shared name), then lanes A to E in parallel (A core, B detector, C hooks and guard mod, D UI, E hardening), then Tasks 20a to 23 (integration, adversarial rounds, contract run). Each task names its model and effort with a reason.
Agents: spec sections 2 to 5 and the T1/T2 spike Opus (high); plan lane details, spec fix rounds and the HTML review page Sonnet (high); plan consolidation Opus (high); red-team reviews code-reviewer Opus (high); privacy-reviewer Sonnet; changelog check web-fetch. Lead: Opus 5.5 high.

## Next

1. **Fresh implementation lead session (Fable 5.2)** runs `docs/plans/2026-12-14-m3-wave1-needs-you-fixes.md` with subagent-driven development: Task 0 first and alone, then lanes 1 to 5 in parallel worktrees, each task one PR into `feat/m3-workflow`.
   - The lead tests and debugs itself; the user is not needed for test runs. Drive the app through the local API, scripts and a window that does not take focus.
   - Task 4.0 (blind noise sets) starts right after Task 0. Its authors work outside the repository with a written brief only. The lead keeps the held-out file outside every checkout and commits only its SHA-256 at the freeze.
   - Every PR is rebased on the current `feat/m3-workflow` and checked again before merge (plan, Global Constraints).
2. **Wave 2** (workflow features) is built in two slices (user decision 2026-12-14). Slice A, the gate loop: spec `docs/specs/2026-12-14-m3-wave2a-gate-loop-design.md` approved on 2026-12-15 (PR 78), screens 1A, 2A and 3A; its implementation plan `docs/plans/2026-12-15-m3-wave2a-gate-loop.md` was approved on 2026-12-17 (PR 79). Building started on 2026-12-17 with lane D (the review page); the status is under "M3 wave 2 slice A implementation" below. Slice B (side chat and advisor) needs its own brainstorming; the spike `docs/spikes/2026-12-14-m3-w2b-sidechat.md` is its input. The end-of-turn check (addendum D4) moved to the M4 gates.
3. **User checks** (only a person can do them; rows in `docs/spikes/2026-11-30-m2-contract-run.md`): the card on screen within 2 s (step 2); toast banner, click, Notification Center, Do Not Disturb and cold start from a toast (15, X3); standby with a busy session (18); T3 with the bypass disclaimer (17); a session-written mod in `~/.claude/dev-mods/` with K6 (12 part 4). Not executed by agents: they need a person at the screen or a change to a safety or system setting.
4. **Open after wave 1's scope** (not in the plan): F3 (an open question case keeps the stall tick off; wave 2's stall design); the `checkChain` false positive on 2.1.332; an own blocking Stop hook (PR 70 leftover b; wave 2); the F1 leftovers (Cancel waits up to 15 s, the 404 race); the guard's token going once to a stale port after a crash; the empty protected-branch list without session context; a content hash for installed mods (needs a timing spike).
5. **Housekeeping:** the private-names list for the pre-push gate is missing on the build machine, so only gitleaks runs there; old worktrees under `.claude/worktrees/` were cleaned up on 2026-12-14 (a live M3 worktree was removed with them once: keep `m3-*` worktrees).

Backlog ideas live in `docs/backlog.md`.

## Decisions by the user (session 1)

- Name: Orchtopus. "Orch"-style naming is welcome where it fits, also for the pixel-art pet.
- Public repo on GitHub under the user's account. Everything in the repo is English.
- The human gate at the end is "release PR", not merge (E24 overrides G10 and F17).
- Nothing in the user's project repositories if avoidable. Storage location should be selectable.
- GitLab is required (available on another machine of the user, not on this one).
- Mockups in the pack are inspiration. More and more varied design explorations are wanted, made with the design skills, realistic for the workflow.
- Since 2026-11-27 the lead merges every PR of this repository itself after a review by a suitable agent with no open blocking findings.
- The octopus is an animated, customisable character with styles and accessories; interactions get a motion pass.
- Messages to the user: a red block with what the user must decide or do comes first; green marks FYI (see `CLAUDE.md`).
- 2026-11-27, after the M1 spike: the `.claude` folder inside a project repository may hold what Claude Code or Orchtopus create there (for example the worktrees of background sessions). Orchtopus content such as the wiki stays outside the repository folder. For anything in `.claude`, Orchtopus checks whether it would be pushed (tracked or git-ignored). This is the lead's reading of a short message; confirm the details in the M1 spec.

## Decisions by the user (2026-11-28)

- Every Claude Code setup, model, effort or harness choice rests on `docs/evidence/claude-code-setup.md`: a current official source or our own measurement, otherwise the documented default or a setting. No unexplained own numbers. Quality first; usage optimisation later.
- Lead: Opus 5.5 `high` by default; Fable 5.2 chosen per phase or task. Haiku only for classification and routing; summaries and mechanical work on Sonnet.
- One lead session per phase (brainstorming, spec and plan; implementation), handoff through this file.
- Plans mark parallel lanes; independent tasks run in parallel (used from M1 Task 3 on). The rule "at most three Opus agents" is withdrawn.
- Agent task board as in Anthropic's multi-agent post: build it in the SQLite event log, behind the user's gates (backlog).
- WSL2 sandbox: a setting per project with a setup assistant, later possibly the default (backlog).

Done in the M1 fix wave (from the evidence register): minimum Claude Code version 2.1.295 with a "not tested" hint below 2.1.332 [EV-H10] (M2 raises the minimum for its sessions to 2.1.332, see the M2 spec); drop the 120-word limit of the workflow-instruction test [EV-H8]; state timing constants in one place with their source, and measure stale-after-Stop and start grace [EV-H9]; remove the no-op `timeout` on async state hooks.

## M1 leftovers

From the fix-wave Defer list and the 47 non-blocking findings of the final review, grouped and deduplicated.

**M2: correctness and security**
- Sessions: project remove ignores a pending `session.start`; the pending-start check compares only the task, not the branch; `stop()` has no skip for a stopped session; a timed-out `--bg` without ids cannot be stopped on remove (look it up by worktree path); auto-selection resumes a stopped session through POST /open (lead decides: intended, or a Resume button).
- Startup: mutating routes are live before poll and resume (answer 503 until ready, or serialize `session.open`); the data-folder character check runs after `session.created` (move it into validation).
- Session self-approval: a session can read `<data>\api-token` and edit its own settings and hook files (add deny rules `Read(<data>/api-token)` and `Edit(<data>/**)`); raw terminal input can answer Claude Code's own permission prompt (gate it on the PermissionRequest hook and the hold button, own capability for terminal input).
- Git and paths: `git fetch` without `--`, no refusal of a leading `-` in branch or remote names; Windows device names (`aux`, `nul`, `com1`) pass `validateTaskName`; inspect and add check `DRIVE_PATH` on the input string, not the realpath (symlink to a UNC share); `where claude` searches the current folder first.
- Token file: the empty temp file starts with the data folder's inherited ACL, so a principal that folder allows can open it before `restrictToCurrentUser` and read the token through that handle later (Windows checks access only on open). It matters only for a data folder with a wider ACL. Fix: a `<data>\secret\` folder restricted once with an inheritable user-only ACE (`*SID:(OI)(CI)F`), with the temp file created there.
- Stored data: the first prompt stays verbatim in `action.started` params in state.db; raw `error.message` and CLI stderr in logs need a shared redaction helper.

**M2: first-run UX for non-experts (user findings from Task 17)**
- Setup items that are ok show grey marks. Show a clear green check with a word.
- The add-project dialog shows too many settings without explanation (example: unsure about `.env` copying although `.gitignore` exists). Pre-fill defaults, add a one-line explanation per field, hide rarely needed fields under "Advanced".
- "needs you" after a turn that ended with a question gives no hint. Show "Answer in the terminal" or the question until the M2 cards exist.
- After a failed remove, Cancel leaves the session stopped with "Terminal closed". Say so in the dialog, or stop the session only after the worktree checks pass.

**M2: UX, renderer and docs**
- Session view: failed-start reason truncated without `title`; Reattach shown for a session that never started; copy-list hints never reach the UI; xterm `minimumContrastRatio` 4.5 on the light theme; TerminalView reuse path; StrictMode double POST /open in dev.
- Dialogs: setup status words show raw ids (ok, hint, problem, info) and the e2e pins them; no branch error when the branch field is cleared; selection after a start can jump to the first row; trust poll runs a full inspect every 2 s; project menu keeps a stale error and removes without confirm.
- Renderer client: no unit tests for backoff, 401 refetch and 4401 reconnect; `host.orchtopusTerminal` ships in production for the e2e; xterm font not rebuilt on a theme switch.
- Spec and plan text: trust terminal is killed without `/exit`; `git fetch` writes `FETCH_HEAD` and remote refs (Done-when 6); "running" has no time bound for `working` / `idle`; `fix: null` for several setup items; plan says minimum 2.1.302 and lacks `@types/better-sqlite3 9.6.0`; extra scope (single-instance lock, `startup-step.ts`, `envelope-event.ts`, standalone bundle plugin).

**M3: hard-block set**
- PR block misses `eval`, `iex` / `Invoke-Expression`, `source <(...)`, `bash <<<`, PowerShell `-Command` prefixes such as `-Comm`, `cmd /cgh ...`, backtick and backslash escapes, heredoc bodies, `gh api`, `-EncodedCommand`, `Start-Process`.

**Backlog**
- Hardening: `connect-src` allows every loopback port; `writePortFile` failing after listen leaks the server; `app.exit(1)` leaves `api.json`; trust terminals have no idle timeout or count; 1008 close without a terminate fallback; `elsewhere` read from output text; a prompt starting with `-` gets a leading space.
- Refactors: four copies of temp-plus-rename; `z.object` vs `z.strictObject` and the repeated StartSessionInput schema; store pass (step after fail, prepare per event, prefix routing, insert semantics, weak projection asserts); `resolveBase` `base: ''`; module-level envelope listener; double `matchSession`; `KEPT_FIELDS` per mode; export `EXCLUDE_LINE`; test helper under `src/main`; cli.ts maxBuffer error, `where` timeout, `whereClaude` untested.
- Perf and rare cases: trust read twice per inspect; one `check-ignore` per file; a remote named `team/acme`; detached HEAD falls back to `main`; stat and cp errors per copy-list entry; `rememberStart` not logged; `Read(/.env)` semantics in user settings; launcher `chcp` not restored (after Task 17).
- Tests and tooling: shared `e2e/helpers.ts`; `dialogs.spec.ts` teardown without `?.` and a request listener never removed; fake CLI liveness is pid-only.
- Design polish (needs DESIGN.md or tokens): dialog scrim and `size.dialog` token; list min and max and stroke 1.5 as tokens; terminal frame header, lamp halo, octopus; danger tint for destructive confirms; input focus rule vs the 2 px ring; `.btn:active` scale on keyboard presses; green check in the trust step; aria-live in the copy button; no-projects note; Figtree and JetBrains Mono not bundled.

## Open decisions

- **Addendum on Claude Code best practices** (`docs/specs/2026-11-27-claude-code-best-practices-addendum.md`): approved by the user on 2026-11-27 with the merge of pull request 6. It overrides the product spec where they differ (auto mode by default, minimum Claude Code 2.1.302, Stop hook check, simpler context management, extended learnings). It adds five questions to the M1 spike. D1 (auto mode) still depends on the spike. Read it before the M1 spec.
- From the M1 spike, carried into M2 (check each against the M2 spec; the Claude Code internals findings behind them are in [`progress-archive.md`](progress-archive.md)):
  - Background sessions, per the docs, move into `.claude/worktrees/` inside the repository and commit, push and open a draft PR when they finish. The user allows the worktrees in `.claude/` (see "Decisions by the user"), so `worktree.bgIsolation` can stay at its default if the folder is not pushed. The automatic commit, push and draft PR still collide with the release gate: block them with a workflow instruction and the hard-block hooks, and test it before code depends on it.
  - A rule for stale `working` / `idle` in `claude agents --json` (after Esc on a prompt and after a `Stop` hook continuation). The same value appears briefly at process start, so the rule needs a time or hook condition. `blocked` / `idle` is not a reliable "asked a question"; `stopped` appears after `claude stop`.
  - The terminal permission prompt is live while the `PermissionRequest` hook waits: the card must close when the terminal answers first.
  - The classifier inbox (`PermissionDenied`), the "auto mode paused" state and the effect of `autoMode.environment` rest on the docs only. Build them so they degrade to nothing if the hook never fires. D1 stands provisionally until a classifier decision is observed.
  - Parked dangerous commands: keep the spec's pause-session fallback as an option; not working around a park was seen in 3 single runs only.
  - Side chat: recheck that `--strict-mcp-config` empties the tool list before relying on it.

## Gotchas

- Never send `/model` into a session: it saves the model as the user's default for new sessions. Set the model with `--model` at start. The same care applies to every slash command that writes user settings.
- `--tools ""` keeps MCP connector tools. The side chat command needs `--strict-mcp-config` as well.
- `claude --bg` needs workspace trust for the folder (stored in the user's `~/.claude.json`). The add-project step must handle an untrusted folder.
- Keys written to a fresh `claude attach` PTY before the TUI has rendered are dropped. Wait for the prompt box.

- Anthropic's Agent SDK terms do not allow third-party products to offer claude.ai login. Orchtopus therefore drives the user's own installed `claude` CLI and never handles the login itself. Keep it that way and do not switch to the SDK without an API key.
- Transcript JSONL files and `~/.claude/jobs/` are internal formats. Do not parse them.
- Some hook features need a newer Claude Code than 2.1.292 (`onFailure` from 2.1.295). Check the installed version at app start.
- `glab` is not installed on this machine. GitLab code needs tests against recorded CLI output and a manual check on the user's other machine.
- The prototype has no flows for command palette, context and usage display, or crash recovery.
- TypeScript is held at 6.0.x until typescript-eslint supports 7 (peer `<6.1.0`).
- No `@vitejs/plugin-react`: Fast Refresh needs an inline script that the CSP blocks. Do not add it without a CSP plan.
- CSS for the renderer is linked from `index.html`, not imported from TS. CSS imported from JS is injected as `<style>` in dev and blocked by the CSP.
- The sandboxed preload must stay CommonJS. Do not add `"type": "module"` to `package.json` without forcing the preload format.
- `ELECTRON_RUN_AS_NODE` in the environment breaks `npm run dev` and `smoke:native`.
- The Vitest config is `vitest.config.mts`. `package.json` has no `"type"` field, and Vite warns for a `.ts` config.
- `.gitattributes` forces LF. Without it, Windows CI fails Prettier and the workflow regex tests.
- e2e launches pass `colorScheme: null`. Playwright otherwise forces the light colour scheme and the dark-mode test cannot pass.
- `getLastWebPreferences` is missing from the Electron 45 types. e2e uses it through a type-only cast. Re-check it on an Electron upgrade.
- `ORCHTOPUS_BACKGROUND_WINDOW=1` makes the app show its window without taking focus. The e2e suite sets it.
- npm 11 skips the install scripts of node-pty and better-sqlite3 (allowScripts gate). The bundled prebuilds load without them.
- `npm audit` reports 6 moderate advisories (minimatch through electron-builder), none high. Upgrade in its own PR.
- A red check that launches a broken package shows an Electron error dialog on the desktop.
- Known gap: CI does not run `npm run package`.
- In three handover themes the decision card chrome is hard-coded amber, also for the danger and PR cards. Do not copy that.

## Gotchas from M2

- A session start takes about 12 s to terminal ready on the test machine (median of 3, real CLI 2.1.332; it was 34.2 s before PR 73). Do not read a slow start as a hang.
- The new-session dialog defaults to Mode Auto and Model and Effort Default (F2). Set manual, haiku and low by hand for test runs.
- `ORCHTOPUS_BACKGROUND_WINDOW=1` suppresses toasts as well as focus. Leave it unset for any toast check.
- No toast is sent while any Orchtopus window is focused. Minimize the window before a toast check.
- The `ui` token lives only in memory. Without a debugging port on the running instance, an agent cannot decide cases through the API; a second `claude attach` takes the session over from the app's own attach process.
- The agent harness rejects long `sleep` calls, so the stalled card (step 11) was not reachable live with default times.
- The mod load order (guard first) is observed, not promised. Repeat T1 on every Claude Code update.
- On 2.1.332 each debug chain line names one module, not a comma list. `checkChain` therefore reports any user mod with its own line on a guard event as ahead of the guard, wherever it sits in the chain; in this run only `@builtin` modules had such lines.

## Gotchas from M3 wave 1 planning

- A second load flake in `src/main/sessions/session-service.test.ts` showed on CI for PR 77 (docs only): "open waits for a start that is still running, then attaches" failed with `HttpError: This session never started; remove it and start again` (`session-service.ts:1041`, called from `:1114`). Cause not proven. It may be a real race (an open that reads the row before the running start has stored its ids), so plan Task 3.3 looks at it together with the E3 flake.
- A third flake, in the e2e, showed on CI for PR 78 (docs and spike scripts only): `e2e/needs-you.spec.ts:213` "terminal answer first with the page in step: the card closes on its own" failed with `EPERM, Permission denied` on the temp folder `orchtopus-e2e-data-*`; one re-run of the job passed. Cause not proven; a guess is a file still open at teardown on Windows. It belongs to the flake work of plan Task 3.3.
- A subagent of a lead that runs in another folder cannot read notes outside the trusted folders of that session. Put notes for agents inside the worktree or pass the content in the brief.
- Review pages are not committed (review-page template spec); the lead builds them outside the repository and sends them to the user.

## Gotchas from the M1 fix wave

- The CI flake (F17) did not reproduce locally (20 runs under load, about 820 parallel `worktree add` calls). Hypothesis: git or a child of `worktree add` failed to start under CI load (`0xC0000142`), or its `reset --hard` child died. `gitFailure` now names the exit code, so the next failure shows the cause.
- Claude Code 2.1.332 starts a new `session_id` on `/clear` (observed once: the `startup` and `clear` SessionStart inputs differ). Orchtopus follows it only from a live envelope while the session runs; whether `claude agents --json` shows the new id is unchecked.
- The same flake class showed up again on PR 34 (docs only): a fixture `git push` to a local bare repo in `tooling/pre-push.test.ts` died with "send-pack: unexpected disconnect" (status 128); one rerun of the job passed. Watch for git children dying under CI load before adding retries.
- zod 4 `.max()` on strings counts code points, not `string.length`; use `.refine` on `.length` where UTF-16 units matter.
- `npm run check` does not run the e2e. Run `npm run build && npm run e2e` before pushing a change that touches the UI or the setup checklist.
- `npm ci` outside CI installs the pre-push gate into the shared git dir (`core.hooksPath`) for every worktree; pushes then need gitleaks on PATH (`winget install Gitleaks.Gitleaks`).
- Subagents cannot create files in a worktree that is not their own session's. Dispatch each task with `isolation: "worktree"`, reset to the lane tip, `npm ci`; push lanes by commit id.
- The old test helper leaked about 1,380 `orchtopus-gitcfg-*` folders in `%TEMP%` (A1 replaced it). They are safe to delete by hand.
- Vitest: `npm test` runs the `unit` project, then the `process` project. A new test that spawns a process must be added to `tooling/vitest-process-files.mts`; the pin test fails otherwise.

## Gotchas from M1

- xterm needs the CSP exception `style-src-elem 'self' 'unsafe-inline'` (security.ts, index.html), reviewed by the security-reviewer. Keep the renderer free of innerHTML. After a WebGL context loss the DOM renderer loses 24-bit colours (the CSP blocks style attributes) and logs CSP violations the e2e does not check.
- The main process sets `NoDefaultCurrentDirectoryInExePath=1` before any child process, so libuv never runs a `git.exe` or `where.exe` from a repository folder. libuv reads it from the parent; a child env alone does not help. Claude Code processes get `claudeEnv()`, which drops it, so cmd.exe in the user's sessions behaves as usual. git and `where` keep it.
- Flaky git and session-service tests under 100 % CPU (EPERM on temp cleanup, timeouts with many workers). Done: test timeout 30 s in `vitest.config.mts`, a `removeDir` retry loop in `src/main/test-helpers/temp-repo.ts`, waiting for the PTY exit before removing fake folders, a `check-ignore` retry in `detect.ts`, a stable repo snapshot in the e2e. Left: node-pty "AttachConsole failed" traces and one vitest worker crash seen on Windows; watch CI.
- F6 is the way out of a terminal, because xterm keeps Tab and Esc for the PTY. F6 moves to the selected row (session view) or to Close terminal (trust step). Both show the hint "F6 leaves the terminal".
- The fake CLI kills a command hook without a `timeout` after 60 s; real Claude Code waits 600 s by default. Do not read hook timing from the fake.
- `--permission-mode` takes `manual`, not `default`.
- Electron fuses: keep `RunAsNode` on; the hook launcher runs the app's executable in Node mode. Packaging must not flip it silently.
- A stale `api.json` after a crash can point hooks at a port another local process holds, and that process gets the token. Accepted in M1 (a pid check was added); revisit in M2, where hooks carry decisions. Spooled events carry no token: never let them drive privileged actions.
- Once the data folder location is configurable, `bin\` must not be writable by others.
- A dev `state.db` from before 37db898 lacks `context_at` (MIGRATION_1 was edited in place). Delete the dev data folder.
- Dev watch mode does not rebuild `out/main/hook-helper.js` when only the helper changes.
- A failed start after `session.created` answers 201 with the failed SessionView.
- For Task 17: `chcp 65001` with a non-ASCII exe path leaves the console code page changed (look at the attached TUI); Claude Code must write `hasTrustDialogAccepted` at once, because closing the trust step kills the PTY; check xterm contrast of the real CLI colours on the light theme.
- Before merge the lead confirms a green windows-latest CI run of the pushed branch.
