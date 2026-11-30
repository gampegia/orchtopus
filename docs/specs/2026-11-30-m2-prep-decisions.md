# M2 "Needs you": preparation and decisions so far

Date: 2026-11-30
Status: input for the M2 brainstorming and spec. The user chose approach A and accepted the lead's picks 1 to 12 on 2026-11-30 ("A, all picks ok"). The spec still needs the user's approval.
Lead: Opus 5.5 high. Claude Code 2.1.332 (still the newest release on 2026-11-29).

## What M2 covers

From the implementation guide, the product spec (section 7), the addendum and the M1 leftovers:

1. Permission cards from a `PermissionRequest` hook: Allow once, Always allow in this project, Deny. Terminal fallback; the card closes when the terminal answers first.
2. Dangerous commands: hold card (hold the button for 1 s to allow once), park when the hook's time runs out, one-time release bound to session, exact command and working directory, plain-words blast-radius summary. Plus `PreSkillShellCommand` (deny only) for skill shell commands.
3. One inbox across projects, a card above the session, the line "Also waiting". Reasons: permission, dangerous command, question from Claude (`AskUserQuestion`), auto mode block (`PermissionDenied`), auto mode paused, stalled.
4. Stalled detection.
5. Windows notifications through a rule layer (one channel now: toast).
6. Mods: users' mods keep running behind an Orchtopus guard mod (approach A below).
7. M1 security leftovers: the session must not be able to read the API token or fake a decision; stale `api.json` now that hooks carry decisions; 503 until ready; a shared redaction helper.

## Inputs (all merged into main)

| Topic | Document | PR |
|---|---|---|
| Docs and changelog check | `docs/research/2026-11-29-m2-claude-code-check.md` | 20 |
| Windows notifications | `docs/research/2026-11-29-windows-notifications.md` | 21 |
| Dangerous-command detection | `docs/research/2026-11-29-dangerous-command-detection.md` | 22 |
| Auto mode classifier blocks | `docs/spikes/2026-11-29-classifier-blocks.md` | 23 |
| Needs-you and stalled signals | `docs/spikes/2026-11-29-needs-you-signals.md` | 24 |
| Mods behind an Orchtopus guard | `docs/spikes/2026-11-29-mods-guard.md` | 25 |
| Earlier spikes | `docs/spikes/2026-11-28-mods-vs-hooks.md`, `docs/spikes/2026-11-28-cross-session-messaging.md`, `docs/spikes/2026-11-27-m1-claude-code-internals.md` | 16, 18, M1 |

Evidence ids for all of them are in `docs/evidence/claude-code-setup.md`.

## Approach (chosen by the user: A)

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Documented hooks are the base (exec-form command hooks that ask the app and wait; `onFailure: "block"` for the danger check). An Orchtopus guard mod, loaded first with `--plugin-dir`, shields the hooks from users' mods: it holds dangerous commands and blocks PR commands before users' mods see them and refuses deciding mods Claude writes in the session. Both ask the same app, so the user sees one card and gives one release. | Users' mods keep running. Two parts to build. The mod order is observed, not documented (re-test on every Claude Code update). |
| B | The guard mod does everything (cards, hold, PR block). | Fewer parts, no hook timeout, but the mods API is young and the order undocumented (the concept deferred the bridge mod, E35). |
| C | Hooks only; deciding mods switched off per session with `enabledPlugins: false`. | Simplest and certain, but the user's deciding mods (for example Blast Radius) do not run. Stays the fallback where A cannot prove its place (managed settings, Team or Enterprise login, a mod that loaded before the guard). |

Lead's calls that come with A:

- Hooks and the guard may only ask and report. Only the user interface decides. The app signs each decision (hold id, nonce, decision) and hooks and the guard verify it, so a process started by the session cannot fake a release, also not while the app is down and its port is free. Separate capabilities for hook clients and the UI.
- The signing key pair is made in memory at each app start; only the public key is written for hooks and the guard. Holds from sessions that outlive the app fail closed (deny) until the app is back and the user decides again.
- Deny rules keep the session away from the token and Orchtopus' files. The guard's files are hash-checked before every start and watched during the session; a change stops the session. M2 tests whether `--plugin-dir` mods reload on a file change.
- `permissions.disableBypassPermissionsMode: "disable"` in every session's `--settings`. So `crossSessionInbound` stays unset (the bypass case cannot happen) and the open messaging decision is closed.
- Per-session values go in the `env` key of `--settings`, not in the process environment of `claude --bg`.
- A release after a park is sent to the session through the PTY as the user's own turn, not through cross-session messaging.
- "Always allow" goes into Orchtopus' rule store and, for the running session, through `updatedPermissions` with destination `session`.
- Hooks are the main state signal; `claude agents --json` (0.3 to 4.9 s per call) confirms.
- The M2 plan has an adversarial test round for the dangerous-command detector: two review rounds of the research each found new evasions.
- The mod order with an installed marketplace mod is tested in M2. That needs one install of a test mod at user scope: ask the user first.

## The user's picks (accepted 2026-11-30)

Dangerous commands:

1. Force push: hold, allow once with the button. A push to a protected branch stays a hard block.
2. Deleting regenerable folders inside the worktree (`node_modules`, `dist`, `build`, ...) when the path is literal, has no `..` and git tracks nothing below it: no hold. A project setting, on by default.
3. `git checkout -- <file>` and `git restore <file>`: hold for every path for now.
4. Non-recursive wildcard deletes (`rm *.log`): off by default until the blast radius can tell whether uncommitted files are among the matches.
5. Read `package.json` scripts and git aliases (read-only) to catch hidden deletes.

Detector, lead's call: Bash through unbash, PowerShell through tree-sitter-powershell, a small cmd.exe splitter, one normaliser, rules as data; text that cannot be read safely becomes `unreadable-command` and gets the hold. Shell-init idioms (`eval "$(ssh-agent -s)"`) get a short exact allow list, versioned with the rules. Blast radius runs `git` by absolute path and never runs project tools.

Notifications:

6. Content is private by default: "A session needs you", no project name, no command.
7. Windows Do Not Disturb wins, also for dangerous commands; breaking through is an opt-in setting.
8. A click on the toast opens the card. No buttons on the toast.
9. Electron writes a Start Menu shortcut and an HKCU registration (needed for clicks). A "reset notification registration" action and the uninstaller remove them.

Other:

10. An auto mode block becomes an inbox entry. "Allow once" creates a one-time release and sends the session a message that names the command and the risk (`retry: true` alone is only a hint).
11. Questions from Claude (`AskUserQuestion`) become cards in M2. "Ask the advisor" comes in M3.
12. Stalled: `status: busy`, no hook event for 10 minutes, no running background task (a setting).

## Additional inputs from the 2026-11-30 review

Inputs only. They add no decisions. The brainstorming picks from them.

**Signing threat model (state it first in the brainstorming)**

- A process started by a session runs as the same user. It can overwrite the public key, change the helper and read app memory. Deny rules bind only Claude's own tools.
- The brainstorming states the threat model first: accidents and normal tool use, not a hostile same-user process.
- Keep the cheap parts: only the UI can decide; deny when the app is down.

**Security**

- Session self-protection: deny or hold writes to settings files, clear `NODE_OPTIONS` in the launcher, set Electron fuses, watch the data-folder `bin`.
- PR block: cover the M2 parser plus the `//c` and `/s/c` cases plus `mcp__*` PR tools.
- API token: an exact-match deny rule for the token file.
- Verify the server before sending the token (pid reuse after a crash).
- Own git calls run with an empty `hooksPath`, `fsmonitor` off and filter drivers off.
- Refuse a symlinked `.claude` folder.
- Drop more `GIT_*` variables from the child environment.
- Store commands as hash plus redacted text.
- No "Always allow" for secret-shaped literals.
- A migration scrubs old stored prompts.
- Check `SO_EXCLUSIVEADDRUSE` on the API port.
- Write a log file and show a message when startup fails.

**Detector**

- Promote `spikes/dangerous-commands/cases.mjs` to one two-way corpus (must hold, must pass).
- Cases to cover: cd tracking, junctions, 8.3 names, `/c/` paths, quoted `git -C`, `grep -r` and `rg -uu` on `.env`.
- Deny reasons name a next step.
- Measure the cold start of the hook helper.
- Recorded hook fixtures, including BOM and CRLF.
- Opt-in contract run against the real CLI.
- Project rule files may only add holds, never remove them.

**State and inbox**

- SQLite `synchronous=FULL`.
- `VACUUM INTO` a backup before the next migration.
- Reset the stalled timers on power resume.
- Identical-ask counter.
- Quit sheet when requests are open.
- Toast hygiene (no stale or duplicate toasts).
- Card label "outside worktree".
- Rule store with stable ids, a version and events.
- Deny with a note, plus a keep-going or stop choice.
- Spooled requests never become live cards (unique case key).
- Route capability declarations.
- One needs-you count; a stale count is never shown as 0.
- Make invisible and bidi characters visible on hold cards.

**Tests**

- Data-folder secret sweep.
- State x route grid.
- Stream equals snapshot.
- Settings golden file per CLI version.
- Registry of every spawn and git call.

**Worktree and UX**

- Default-branch detection order, editable.
- `git worktree lock`.
- Hint for the npm `claude.cmd` shim.
- Ask for settings when they are needed, not up front.
- Recheck `CLAUDE.md` shadowing in worktree sessions at a real path.
- Event-log growth policy.

## Next

1. A fresh lead session runs the M2 brainstorming from this file, `docs/progress.md` and the inputs above: play back the design in parts, then the spec (`docs/specs/`, reviewed by the builder check and shown to the user as an HTML review page), then the plan with parallel lanes.
2. M1 (PR 19) waits for Task 17 with the old lead; M2 implementation starts on top of M1.
