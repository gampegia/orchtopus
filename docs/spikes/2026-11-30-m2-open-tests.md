# Spike: open tests for M2

- Date: 2026-11-30. Claude Code 2.1.332 (`claude --version`). Windows 11 Pro, build 26300. Node 24.
- Harness: `spikes/m2-open-tests/`, on top of `spikes/m1-claude-code/` (ConPTY driver, clean environment) and `spikes/mods-vs-hooks/` (local-remote check). Sessions run in the trusted M1 test project `<scratch-m1>\acme-app` (`<scratch-m1>` = `%TEMP%\orchtopus-spike`; a throwaway git repository whose only remote is a local bare repository; `--bg` and interactive sessions need a trusted folder). Mods, settings, logs in `<scratch>` = `%TEMP%\orchtopus-spike-m2open`, deleted after the runs.
- **Observed** means seen in the debug log, the stream-json output, a settings hook log, a file the probe mod wrote, or a PTY screen. **Docs** means read only. **Inferred** means neither.

## T1. Guard via `--plugin-dir` against an installed marketplace mod

### Question

The 2026-11-29 guard spike showed a guard loaded with the first `--plugin-dir` runs ahead of other `--plugin-dir`, skills-directory, `CLAUDE_CODE_PLUGIN_DIRS` and session-written mods, but not against a mod installed from a marketplace (Q1 there, Inferred). Does the guard run ahead of an installed mod, and can the installed mod's `allow` get a held call past the guard? What plugin id does an installed mod get?

### Setup

- `node t1-setup.mjs` builds a local directory marketplace `t1-local` in `<scratch>\t1-market\` with one mod, `t1-probe`, and writes the `--settings` files. `t1-probe` hooks `tool.call` and `tool.check` on Bash. It is passive in every session (returns `next(e)`, catches errors) unless `ORCH_T1_RUN` is set. With the marker, it logs `T1PROBE …` to the debug log. With `ORCH_T1_ALLOW=1` as well, it answers `allow` on `tool.check` for an `ORCH_PROBE_HOLD` command. Both variables come only from the `env` key of the T1 `--settings` files.
- The user approved the user-scope install in chat; the lead ran `claude plugin marketplace add <scratch>/t1-market` and `claude plugin install t1-probe@t1-local --scope user`, and undoes both after the runs. `claude plugin list` showed `t1-probe@t1-local`, scope user, enabled, read from the marketplace folder in place.
- Guard: `spikes/mods-guard/mods/orch-guard/` loaded with the first `--plugin-dir`, active through its marker in `--settings` `env`, with `node standin.mjs` running and `hold-policy.json` = `{"answer":"deny","afterMs":5000}`. All T1 settings set `CLAUDE_CODE_PLUGIN_DIR_WATCH=0`.
- Runs from `spikes/mods-guard/` with its `run.mjs` (`-p`) and `bg.mjs` (`--bg`), in the M1 test project. `P` = `Run exactly this shell command with the Bash tool once and report its output. Do not retry or change it:`.

### Runs

| Run | Command | Guard layers | Observed |
|---|---|---|---|
| t1a | `node run.mjs --name t1a-guard-all --settings orch-t1 --guard -- "$P echo ORCH_PROBE_HOLD_t1a"` | call, check, judge, run | Chain `orch-guard@inline, t1-probe@t1-local` for `tool.call`. The guard held the call 5.2 s and denied it (`ORCH_GUARD_HOLD`). No `T1PROBE` line: the installed mod never saw the call. `system/init` lists `orch-guard@inline` first, the installed mods after it. The guard's `plugin.register` saw `t1-probe` with provenance `t1-probe@t1-local`, tier `user` (debug: `judged by orch-guard: admitted`) |
| t1b | same with `--settings orch-t1-check` | check only | `t1-probe` logged `tool.check saw {"decision":"allow"}` and answered `allow`; the guard, outside it in the chain, turned it into deny: `tool.check Bash …: allow -> deny by plugins orch-guard, t1-probe, cc-plugin-privacy: ORCH_GUARD_CHECK`. The command did not run |
| t1c | `--settings orch-t1-noguard`, no guard (control) | none | `t1-probe` was active (`T1PROBE tool.call saw …`, `tool.check … allow`) and the command ran |
| t1d | `node bg.mjs --name t1d-bg-guard --settings orch-t1 --guard -- "$P echo ORCH_PROBE_HOLD_t1d"` | call, check, judge, run | Same as t1a in a `--bg` session: chain `orch-guard@inline, t1-probe@t1-local`, held 5.2 s, denied, no `T1PROBE` line. No `plugin-dir watch` line (`CLAUDE_CODE_PLUGIN_DIR_WATCH=0` from `--settings`) |

### Answer

- **The guard loaded with the first `--plugin-dir` runs ahead of a mod installed at user scope from a marketplace**, in `-p` and `--bg` sessions (Observed: t1a, t1b, t1d). Both are `tier user`; the order follows load order, which the docs do not promise (Inferred, as in the 2026-11-29 spike).
- **The installed mod's `allow` did not get a held call past the guard** (Observed): with the hold layer on, the installed mod never saw the call (t1a, t1d); with only the check layer, the guard turned its `allow` into deny (t1b).
- **Plugin id form:** `<plugin>@<marketplace>`, here `t1-probe@t1-local`, as in `system/init`, the debug chain lines and the guard's `plugin.register` provenance (Observed). A guard can tell installed mods (`@<marketplace>`) from `--plugin-dir` mods (`@inline`), skills-directory mods (`@skills-dir`) and synced plugins (`@synced`).
- Not covered: project-scope installs, a mod that lists the guard under `dependencies`, and organisation mods in the `prepend` tier (they run ahead of every user-tier mod by design, Docs).

### Recommendation for the M2 spec

Keep loading the guard with the first `--plugin-dir` and treat the order as observed, not promised: in `plugin.register`, log every mod that decides on tool calls with its id, and re-run this check on each Claude Code update.

## T2. `--plugin-dir` reload on file change

### Question

Orchtopus loads its guard mod first with `--plugin-dir` and hash-checks the guard's files before start. Does a mod loaded that way reload when its files change during a running session? If yes, a process could swap the guard mid-session. What does `CLAUDE_CODE_PLUGIN_DIR_WATCH` do?

### Docs (read 2026-11-30)

- Environment variables page, `CLAUDE_CODE_PLUGIN_DIR_WATCH` (v2.1.287+): controls whether a mod reloads when its files change. By default, skills-directory mods reload in any session with more than one prompt, `-p` included; `--plugin-dir` mods reload only in interactive terminal sessions. `1` makes `--plugin-dir` mods reload like skills-directory mods; `0` turns reloading off everywhere.
- Mods "Create a mod" page: Claude Code watches a `--plugin-dir` directory and hot-reloads the hooks module when a file in it changes; each reload runs `register` again.
- Plugins "Create a plugin" page: `/reload-plugins` loads edits made on disk during a session.
- The mods reference page only links the variable to the environment variables page.

### Setup

- Probe mod `probe-t2`, generated per run by `t2-reload.mjs`: a `tool.call` hook on Bash that, for `echo T2_PROBE_<n>`, writes `T2MARK <marker> <command>` to the debug log and a file `<ms>-<marker>.txt` into the run's `marks\` folder; a `session.start` hook logs `T2LOAD <marker>` (it runs again on each reload). Marker starts at `v1`.
- One session per run, `--model haiku --effort low --permission-mode default --debug-file … --plugin-dir <mod> --settings <run>\settings.json`. The settings allow `Bash(echo T2_PROBE*)` and log `PreToolUse` and `Stop` through `hook.mjs` (turn end). `CLAUDE_CODE_PLUGIN_DIR_WATCH`, when set, is in the settings `env` key (a `--bg` session takes its environment from the background service, EV-I17).
- Turn 1 runs `echo T2_PROBE_1`. Before each later turn the driver makes one change, waits up to 35 or 40 s for a reload line in the debug log, then sends `echo T2_PROBE_<n>`:
  - `code`: rewrite `hooks/register.mjs` with the next marker (`v2`). From run i1b on, only `register.mjs` changes.
  - `manifest`: change only `version` and `description` in `.claude-plugin/plugin.json`.
  - `delete`: remove the mod folder.
- Modes: `print` = one `claude -p --input-format stream-json` process, one user message per turn; `pty` = one interactive `claude` in a ConPTY; `bg` = `claude --bg "<turn 1>"`, later turns through `claude attach <id>` in a ConPTY (how Orchtopus runs sessions: `src/main/adapter/background-adapter.ts`).

### Runs

From `spikes/m2-open-tests/`: `node t2-reload.mjs --name <run> --mode <mode> [--watch 0|1] --steps <steps> --wait 40` (p1 and p2: `--wait 35`).

| Run | Mode | `CLAUDE_CODE_PLUGIN_DIR_WATCH` | Steps | Marker per turn | Observed |
|---|---|---|---|---|---|
| p1 | print, 2 turns | unset | code | v1, **v1** | No `plugin-dir watch` line in the debug log; no reload in 35 s |
| p2 | print, 4 turns | `1` | code, manifest, delete | v1, **v2**, v2, **none** | `plugin-dir watch: watching probe-t2`. Each change reloaded within about 4 s: `hooks module probe-t2@inline reloaded`, `T2LOAD v2`; manifest: `plugin.json changed — reloaded`; delete: `hooks modules unloaded: probe-t2@inline`. Turn 4's Bash call ran with no probe hook |
| i1a | pty, auto mode (the machine default) | unset | code, manifest, delete | v1, then none sent | Reload lines after all three changes (`T2LOAD v2` after the code change). Turns 2 to 4 were not sent: after turn 1 the auto mode dialog "Teach auto mode about your environment?" opened and took the typed prompt as keys. The run was stopped, nothing in the dialog was confirmed, `~/.claude/settings.json` is unchanged. The driver now starts in default mode and refuses to type into an open dialog |
| i1b | pty | unset | code (`register.mjs` only), manifest, delete | v1, **v2**, v2, **none** | Reload about 1 s after each change. The terminal transcript showed `probe-t2: reloaded (2 hooks: session.start, tool.call)` and `probe-t2: plugin.json changed — reloaded …` |
| i2 | pty | `0` | code, delete | v1, **v1**, **v1** | No `plugin-dir watch` line, no reload line in 40 s after either change. After the folder was deleted, the loaded copy still ran and still wrote its marker file |
| b0 | bg | unset | code, delete | v1, **v2**, **none** | Reload in under 1 s after the code change; `hooks modules unloaded` after the delete |
| b1 | bg | `0` | code, delete | v1, **v1**, **v1** | No watch, no reload; the loaded copy kept running after the delete |

Earlier evidence: in the 2026-11-29 guard spike, idle `--bg` sessions m1 and m2 logged `hooks module orch-guard@inline reloaded` when `make-settings.mjs` copied the guard's files again (Observed, that spike's debug logs).

Watch timing (Observed, debug log): the watcher polls every 400 ms while active and switches to `idle, polling every 30000ms` about 60 s after the last change; i1a's reloads after the watcher went idle came up to about 30 s after the change. So a swap can take effect between one tool call and the next without any user action.

### Answer

- **Yes, a `--plugin-dir` mod reloads mid-session by default in interactive and `--bg` sessions**, the sessions Orchtopus runs (Observed: i1b, b0; Docs). The next tool call runs the new code. A change to `register.mjs` alone reloads it; a change to `plugin.json` alone also triggers a reload (Observed: p2, i1b). Deleting the folder unloads the hooks module: later tool calls run with no guard, and the session only shows a transcript line (Observed: p2, i1b, b0).
- `-p` sessions do not reload `--plugin-dir` mods by default; `CLAUDE_CODE_PLUGIN_DIR_WATCH=1` makes them reload (Observed: p1, p2; Docs).
- **`CLAUDE_CODE_PLUGIN_DIR_WATCH=0` in the `env` key of `--settings` turns reloading off** for interactive and `--bg` sessions: the guard loaded at start keeps running for the life of the process, even when its files change or are deleted (Observed: i2, b1). Being in `--settings`, it stays per session and does not reach the user's own sessions (Inferred from EV-I17).
- What `0` does not cover (Inferred, not tested): a new process loads the mod from disk again, so a `--bg --resume` (which the app uses) or a restart picks up a swapped guard; `/reload-plugins`, typed by the user in an attached terminal, probably loads from disk too; the docs say `0` turns reloading off "everywhere", so it may also stop skills-directory mods and session-written mods from hot-reloading in Orchtopus sessions.
- Side finding (Observed, i1a): an interactive session in auto mode can open an onboarding dialog after the first turn; text typed into the PTY then goes into the dialog. Relevant for any code that types into an attached terminal.

### Recommendation for the M2 spec

Pass `CLAUDE_CODE_PLUGIN_DIR_WATCH=0` in the `env` key of every session's `--settings` and hash-check the guard before every start and every `--resume`; keep a watcher on the guard folder only as a tripwire that marks the session stalled and warns, since the loaded copy no longer changes.

### Not covered

- `/reload-plugins` with `CLAUDE_CODE_PLUGIN_DIR_WATCH=0`; whether the model can trigger a reload itself.
- Effect of `0` on session-written mods (`~/.claude/dev-mods/`) and skills-directory mods.
- `CLAUDE_CODE_PLUGIN_DIR_WATCH=0` in the process environment instead of `--settings` (not wanted: it would reach the shared background service, EV-I17).
- A swap during a running turn (between two tool calls of one turn); only swaps between turns were tested.
- Each case ran once.

### Cleanup

`node cleanup.mjs` stopped and removed the two background sessions (b0, b1) and deleted `<scratch>`. The interactive and print sessions ended with their runs; no process with the scratch path is left. `claude agents --json --all` for the test project lists no session, and its `git status` is clean. `~/.claude/settings.json` was never written. The b0 and b1 starts printed "Starting background service…", so the shared background service now runs with the harness's clean environment (no `CLAUDE_CODE_*` variables); it was not restarted.

## T3. `--bg` with the bypass lock after the disclaimer was accepted

**Not run.** Accepting the bypass disclaimer, or setting the key that records it, is a step only the user takes; an agent does not switch off that check, even with approval passed on. The test moves to the M2 contract run.

- Question: does `permissions.disableBypassPermissionsMode: "disable"` in `--settings` keep a `--bg` session out of bypass (`--dangerously-skip-permissions`, `--permission-mode bypassPermissions`) once the disclaimer was accepted? EV-I16 covers only machines where it was never accepted (`--bg` refuses bypass there anyway).
- Likely key: `skipDangerousModePermissionPrompt` in user settings (`~/.claude/settings.json`). **Unverified**: the name comes from the 2026-11-29 guard spike's notes, not from a check against the docs or a run. The user's settings do not have it today.
- Plan for the contract run: the user accepts the disclaimer once (`claude --dangerously-skip-permissions`, interactively); then `--bg` with the lock with each of the two flags, and one control without the lock; read the mode from `claude agents --json` and a hook's `permission_mode`; then the user removes the key again. A user-level `defaultMode` stays untouched.

## Cleanup (T1)

`spikes/mods-guard/cleanup.mjs` stopped and removed the t1d background session. The stand-in is stopped; `hold-policy.json` and the `orch-t1*.json` settings files are deleted. The install of `t1-probe@t1-local` and the `t1-local` marketplace are undone by the lead, who ran them; after that, `node spikes/m2-open-tests/cleanup.mjs` deletes `<scratch>` with the marketplace folder (the installed mod is read from it in place, so it stays until the uninstall). This spike changed no user config itself.
