# Progress archive (M0 and M1)

History moved verbatim from `docs/progress.md` on 2026-11-30. The current state is in [`progress.md`](progress.md).

## Done

- Handover pack read in full (concept, implementation guide, templates, mockups, prototype).
- Repository created locally with `main`. Handover pack copied to `docs/handover/`, renamed from the working title to Orchtopus, concept translated to English (`docs/handover/docs/concept.md`).
- `CLAUDE.md`, agents in `.claude/agents/`, `.gitignore`, `LICENSE` (MIT), `README.md`.
- Skills: unslop installed at project scope (`.claude/settings.json`), `pick-ui-library` installed to `.claude/skills/`. superpowers and i-have-adhd already exist at user scope.
- Claude Code internals checked against the current docs (see below).

### M0 tooling (2026-11-27, merged through the pull request of branch `feat/m0-tooling`)

- Scripts: `dev`, `build`, `start`, `check`, `lint`, `format`, `typecheck`, `test`, `e2e`, `smoke:native`, `package`, `audit`. See `CLAUDE.md`, section "Commands".
- CI on `windows-latest` (`npm ci`, `check`, `smoke:native`, `e2e`, `audit`) plus a gitleaks scan.
- Security defaults for the Electron window, covered by unit tests and by 10 e2e tests. The e2e suite also passed against the packaged app in `release/win-unpacked/`.
- Design tokens are built into CSS by a Vite plugin. 114 unit tests.
- Unsigned directory build with `npm run package`.
- Final review: code, security, spec, UI and privacy reviewers on the whole branch, one fix wave (`ee061de` to `fcdd9ea`), re-review approved with no blocking finding.
- The repository has a local git identity with the GitHub noreply address, so commits do not carry a personal e-mail.
- Left for later PRs (none blocks M0):
  - Electron fuses, before any release milestone.
  - `npm` `allowScripts` policy. npm 11 skips the install scripts of node-pty and better-sqlite3; the prebuilds load and `smoke:native` guards it in CI.
  - Packaged build e2e in CI.
  - Refuse `url(`, `image-set(` and `!important` in token values, before themes can be loaded from user folders.
  - `Menu.setApplicationMenu(null)`, bundled Figtree and JetBrains Mono font files, a check for named CSS colours in renderer sources.
  - Document `ORCHTOPUS_BACKGROUND_WINDOW` in the README.

Agents for M0: implementers 10x Opus (medium) plus fix rounds, task reviews 10x Sonnet (medium), final reviews code and security Opus (high), spec, UI and privacy Sonnet, fix wave Opus (medium), re-review Opus (high), docs Sonnet. Lead: Fable. Tasks 7b to 10 and the final review ran as workflows.

### M1 walking skeleton (2026-11-28 to 2026-11-30, merged through PR 19 from branch `feat/m1-walking-skeleton`)

Spec: `docs/specs/2026-11-27-m1-walking-skeleton-design.md`. Plan: `docs/plans/2026-11-27-m1-walking-skeleton.md`.

- Tasks 2 to 16 done: event store and idempotent actions, local API (127.0.0.1, token, event and terminal streams), hook helper with launcher and spool, git worktrees, setup check, fake CLI, base setup with the PR block hook, background-session adapter (`claude --bg`, attach PTY), state tracker and rules, restart recovery, session list, session view with live terminal, add-project and new-session dialogs, trust step, e2e of the whole flow against the fake CLI.
- Fix wave: about 485 review findings triaged to about 310 unique. The 14 must-fix items and the should-fix lanes (A1, A2, B, C, D, E, F, G1, G2, R1, R2) are merged into the branch. The 42 deferred items are in "M1 leftovers".
- Final whole-branch review (code, security, spec, UI, privacy): no open blocking finding after the last fixes. Its 47 non-blocking findings are in "M1 leftovers".
- After the review: `NoDefaultCurrentDirectoryInExePath=1` for the main process, kept out of Claude Code processes (`claudeEnv()`). F6 leaves a terminal; the trust step and the session header show the hint "F6 leaves the terminal".
- Tests on 2026-11-28: 912 unit tests in 69 files (`npm run check` exit 0), 55 e2e tests (`npm run e2e`, all passed).
- Manual real-CLI check (Task 17), 2026-11-29: Claude Code 2.1.332, Windows 11, scratch `acme-app` with a local bare remote, model haiku, effort low.
  1. Add project: passed.
  2. Start `upload-fix`: passed. Live terminal, commit and push to the bare remote. The session first declined `gh pr create` on its own because of the workflow instruction. Asked explicitly, the PreToolUse PR block denied it with the Orchtopus reason, and the model did not try a workaround.
  3. Quit mid-turn: passed. The spool was imported; state and terminal came back.
  4. End task in Task Manager: passed.
  5. Remove: failed first. `git worktree remove` deleted the worktree and its metadata, but Windows kept the empty folder, so every later remove refused with "not a worktree". Fixed in `dbcb396`: an unregistered empty folder is deleted (brief retry while busy), and the session remove skips the clean check for it. Re-test on 2026-11-30: passed. A fresh session was removed through the app (stop, worktree removed, `session.removed` logged, branch kept), and `removeWorktree` removed the real empty leftover folder from the first attempt. The re-test ran with the default data folder because `ORCHTOPUS_DATA_DIR` was set in another PowerShell window; set it in the same window for manual checks.
  6. `git status`, `.git/info/exclude`, `git worktree list` in the main folder: passed. Status shows only the ignored `.env`; `exclude` gained only `/.claude/worktrees/`; `git worktree list` shows only the main folder; the session branches stay.
- CI on windows-latest found what local runs missed: the token file kept SYSTEM and Administrators entries (fixed: `icacls /reset` first, rewrite through a restricted temp file), an 8.3 short temp path in two tests, and a gitleaks false positive on the RFC 6455 sample key (`.gitleaksignore` with one fingerprint).
- M1 is done. PR 19 merged after Task 17 and a green CI run.

Agents for M1:

| Agent | Model and effort |
|---|---|
| implementer | Opus medium |
| code-reviewer and security-reviewer | Opus high |
| spec-reviewer | Sonnet medium |
| ui-reviewer | Sonnet high |
| privacy-reviewer | Sonnet medium |
| merge agents | Sonnet medium |
| triage | Opus high |
| research and verification | Opus high |
| docs writer | Sonnet medium |

Lead: Opus 5.5 high. Workflows ran the parallel lanes. One usage-limit stop was resumed after the reset.

### M1 spike (2026-11-27)

- Findings: `docs/spikes/2026-11-27-m1-claude-code-internals.md`. Harness to rerun the experiments: `spikes/m1-claude-code/` (see its README). Tested on Claude Code 2.1.332, Windows 11.
- Result: M1 uses the background-session adapter (`claude --bg`, one app-owned `claude attach` PTY per session). The child-process fallback is not needed. D1 of the addendum (auto mode by default) stands provisionally: addendum item 1 (classifier) is open, not passed.
- After a review of the verdicts against the logs, the findings were reworded to what was observed, and three reruns closed gaps: R1 (system prompt flags and plugin survive a resume without flags and a respawn), R2 (`onFailure: "block"` blocks a crashing hook in auto mode), R3 (a deny rule wins over a hook `allow` for Bash).
- Confirmed: `--bg` survives the death of its parent (one run, plain Node parent, not Electron) and reattaches with live output; the base setup flags work with `--bg` and persist over attach, resume without flags and respawn (`--agents` and `--name` after a resume without flags are only shown by the resume note); status line runs unattached; `PermissionRequest` http hook (allow, deny, timeout, receiver down); `PreToolUse` hold, park and exact-match one-time release (mechanics); `onFailure: "block"` on crash (manual and auto mode) and timeout (manual mode); skill name in `tool_input.skill`; `Stop` hook with `stop_hook_active`; `SessionStart` and `PreCompact` context; deny rules and hook denies in auto mode; side chat fork idle and mid-turn.
- Not confirmed: a classifier block, the `PermissionDenied` payload and the effect of `autoMode.environment` (no classifier decision provoked), classifier cost (not measurable), that models never work around a parked command (3 single runs, no Opus), `onFailure: "block"` with `exit 1` and with a timeout in auto mode, a deny rule for the SSH key folder, the `--strict-mcp-config` effect on the side chat (not in the logs), maximum hook wait beyond 600 s, automatic compaction, `/goal` through the PTY, PTY input mid-turn, the background-session git behaviour for edits inside the repository (worktree, automatic commit, push and draft PR).

Agents for the spike: 1x Opus (high) for harness, experiments and findings; 1x Opus for the review fixes and reruns R1 to R3. Lead: Fable.

### M0 versions

Exact pins in `package.json`. Source: the "Versions" table in `docs/plans/2026-11-27-m0-tooling.md`.

| Package | Version | Evidence |
|---|---|---|
| electron | 45.5.0 | Bundles Node 24.22.3, Chromium 156, ABI 150; the app and e2e run on it |
| electron-vite | 6.0.0 | Peer `vite ^6 \|\| ^7 \|\| ^8` |
| vite | 8.4.0 | Inside the electron-vite and vitest peer ranges |
| react, react-dom | 19.3.1 | react-dom peer `react ^19.3.1` |
| @types/react, @types/react-dom | 19.3.3, 19.3.0 | @types/react-dom peer `@types/react ^19.3.0` |
| typescript | 6.0.3 | typescript-eslint 8.74.0 has peer `typescript <6.1.0`; npm `latest` is 7.0.2 |
| eslint, @eslint/js | 10.15.0, 10.0.1 | npm `latest`, matching pair |
| typescript-eslint | 8.74.0 | Peer `eslint ^10` |
| eslint-plugin-react-hooks | 7.1.1 | Peer includes `eslint ^10` |
| eslint-config-prettier | 10.1.9 | Flat entry point `eslint-config-prettier/flat` |
| globals | 17.14.0 | npm `latest` |
| prettier | 3.10.1 | `lint` runs `prettier --check .` |
| vitest | 5.1.2 | 114 unit tests pass |
| @playwright/test | 1.65.1 | `_electron` is experimental; 10 e2e tests pass |
| node-pty | 1.1.0 | `smoke:native` PASS; ships win32-x64 prebuilds |
| better-sqlite3 | 13.2.0 | `smoke:native` PASS, sqlite 3.54.1; Node-API prebuilds inside the package |
| electron-builder | 26.18.0 | `npm run package` builds `release/win-unpacked/` |
| @types/node | 24.19.4 | Newest 24.x |

Not installed: `@electron/rebuild` 4.2.1 (not needed, fallback only) and `@vitejs/plugin-react` 6.3.0 (its Fast Refresh preamble is an inline script that the CSP blocks).

### SQLite binding

better-sqlite3 13.2.0: Node-API prebuilds for win32-x64, no compiler and no Electron rebuild needed, loads in Electron 45.5.0 (Node 24.22.3, modules 150) (smoke:native PASS, sqlite 3.54.1). `node:sqlite` in Electron 45: available, sqlite 3.54.1 (INFO line from smoke:native). node-pty 1.1.0 also PASS.

Agents used in session 1: mockup and prototype analysis 2× Sonnet; concept translation 4× Sonnet (medium); Claude Code research 2× claude-code-guide; install command check 1× web-fetch; privacy review 1× Sonnet (high).
## Earlier notes from the Next section

Earlier notes, kept for reference:

The M0 leftovers PR (branch `fix/m0-leftovers`) does the dev reload, redirect handling, parsed `loadURL` value, CI concurrency and the `app://` protocol. The built renderer loads from `APP_ORIGIN` (`app://orchtopus`, `src/shared/app-origin.ts`); M1 Tasks 3 and 12 import it. `location.reload()` fires `will-navigate` in Electron 45, so a reload by the page works with the dev server only; `e2e/dev-reload.spec.ts` checks it against a local http server that stands in for Vite.

The M1 spec must settle the points under "Open decisions" that the spike raised. Start the next lead session with the folder `orchtopus` as working directory so the project agents in `.claude/agents/` load.

Known gap after M0: CI does not build or start the packaged app (`npm run package`); it is checked locally only. Add a packaged-app check to CI when an installer is introduced.

Backlog ideas live in `docs/backlog.md` (first entry: Logitech MX Master 4 integration).

Step 3 is done: the product design spec is merged (`docs/specs/2026-11-26-orchtopus-product-design.md`).

Step 4 is done: the user chose the direction **Lagoon** (round 2, variant B) with the octopus from variant A and the "Then" strip from variant C. `DESIGN.md` holds direction, tokens, components, motion rules and theme structure. Reference mockup: `docs/design/reference/lagoon.html`, tokens: `docs/design/reference/lagoon.tokens.json`. All explorations stay in `docs/design/explorations/` (open `index.html` and `round-2.html` through a local web server, because the pages embed the mockups in frames).

UI libraries chosen with the user: base-ui, cmdk, Sonner, zustand, shiki, plain CSS with CSS variables, react-resizable-panels; later as needed Virtuoso, dnd kit, recharts, motion.

Agents for step 4: 8x Opus (high) for round 1, 3x Opus (high) for round 2, 1x Opus (high) for the reference mockup and `DESIGN.md`, reviews by Opus (spec) and Sonnet (UI and privacy).

## Findings: Claude Code internals

Installed: Claude Code 2.1.332 (updated by the user on 2026-11-27; this section was written against 2.1.292). The items marked *test* are answered in `docs/spikes/2026-11-27-m1-claude-code-internals.md`. Where that document and this section differ, the spike document wins. Known corrections: `claude --resume <id> "<message>"` is refused for a running background session (input goes through the attached PTY only); a typed `/skill` is visible to hooks (`UserPromptSubmit`, `UserPromptExpansion`); `--session-id` is ignored with `--bg`; a second `claude attach` takes the session over.

**Session lifecycle (recommended: background sessions)**
- `claude --bg` sessions run under Claude Code's own supervisor and survive a closed terminal or app. `claude attach <id>` in our PTY shows them. `claude agents --json [--all]` lists them with `state` (working, blocked, done, failed, stopped) and `status` (busy, waiting, idle).
- A reboot stops them. A finished or waiting session that stays unattached for about an hour is stopped; the conversation resumes on attach.
- Fallback: child process in our PTY with `--session-id <uuid>`, recovered with `--resume <uuid>`. Running tool calls, background shells and subagents are lost on resume. Flags such as `--settings` must be passed again.
- *Test:* Windows behaviour, `--permission-mode` and `--append-system-prompt` together with `--bg`, whether the status line runs in background sessions, several attached clients.

**Status line**
- JSON fields include `context_window.used_percentage`, `rate_limits.five_hour` and `rate_limits.seven_day` (each `used_percentage`, `resets_at`), `session_id`, `model`, `effort`, `worktree`.
- Rate limits appear only after the first API response. There is no other documented source for context fill and limits.

**Permissions**
- `PermissionRequest` hook of type `http` fits: it fires only when a prompt would appear. Allow or deny in `hookSpecificOutput.decision.behavior`; an empty 200 falls through to the normal terminal prompt.
- Default timeout 600 s. Timeout or connection error is fail-open: the normal prompt appears. That is the wanted fallback.
- "Always allow" can be written through `updatedPermissions` to session, local settings, project settings or user settings.
- *Test:* whether the terminal prompt is visible while the hook waits.

**Workflow enforcement without the bridge mod**
- `PreToolUse` can deny a Bash command with a reason Claude reads (force push, push to main, `gh pr create` while a gate is red).
- `Stop` hook can block stopping with a reason, capped at 8 consecutive continuations.
- `SessionStart` (also after compaction), `UserPromptSubmit` and `PreCompact` can inject context.
- Skill use is visible through `PreToolUse` with matcher `Skill`, but not when the user types `/skill`. *Test:* the field that holds the skill name.

**Keeping project repos clean**
- Hooks and settings through `--settings <file>` outside the repo; instructions through `--append-system-prompt-file`. Both must be passed again on resume.
- This replaces the managed `CLAUDE.md` section (E17, F30) as the default.

**Side chat and advisor**
- `claude -p --resume <id> --fork-session --tools "" --output-format stream-json "<question>"` forks the session, has no tools and leaves the original untouched.
- Fallback: fresh `claude -p` with a condensed context (plan, diff, last messages).
- *Test:* fork while the session is in the middle of a turn.

**Sending input to a session**
- Background sessions accept `claude --resume <id> "<message>"` as the next turn (not for messages that start with `/` or `!`). Otherwise write to the PTY.
