# Progress

The current plan's task status outranks this file.

Last update: 2026-12-07 (M2 implementation in progress on `feat/m2-needs-you`; lean session and handoff rules in `CLAUDE.md`)

## Goal

Orchtopus: a Windows desktop app (Electron, TypeScript) that runs and supervises several Claude Code sessions across projects with a gated workflow. Requirements: `docs/handover/docs/concept.md`. Build plan: `docs/handover/docs/IMPLEMENTATION-GUIDE.md`.

## State

- M0 tooling and M1 walking skeleton are merged. Their history is in [`progress-archive.md`](progress-archive.md): what was built, versions, the M1 spike and the Claude Code internals findings.
- M2 preparation is merged (below).
- M2 brainstorming, spec and plan are merged (PR 29, below). The user approved spec and plan on 2026-12-01. Implementation is in progress (below).
- The M1 fix wave is merged (below): every item of its spec is fixed with a test or moved to `docs/backlog.md` ("M1 fix wave leftovers") with a reason.

## Milestone history

M0 and M1: see [`progress-archive.md`](progress-archive.md).

### M2 implementation (2026-12-07, in progress on `feat/m2-needs-you`, head f01f9fc)
- Merged into the feature branch: Tasks 2, 3, 4, 5a, 5b, 7, 8, 9, 10+11, 12, 13 to 18, the tar fix, test windows off screen, and the inputs for Tasks 20 to 23.
- Open, in this order: 5c → 6 → 20a → 20b → 20c → 20d → 21 → 22 → 23 (23 is the contract run with the user).
- One Claude session per task, supervised by a top lead that hands off at 50 % context to a pre-started standby (rules in `CLAUDE.md`, "Sessions and context").
- Gotcha: a turn started by another session's message cannot start new sessions, so successors are pre-started in a user-driven turn.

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

1. **Fresh implementation lead session (Opus 5.5 high)** runs `docs/plans/2026-11-30-m2-needs-you.md` with subagent-driven development, lanes in parallel worktrees as the plan marks them.
   - The M1 fix wave (PRs 30 to 33) merged after the plan was written. Before Task 2, check the plan's file paths and names against the merged code (`runGit`, `cleanEnv`, launcher, `--settings` builder, Vitest projects) and fix the plan in a small PR where they differ.
   - T3 and the other user steps run in the manual contract run (Task 23); the user accepts the bypass disclaimer there.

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
