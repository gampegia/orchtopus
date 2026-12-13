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
- **Repeated in the Task 23 contract run (2026-12-13, 2.1.332, Observed, `docs/spikes/2026-11-30-m2-contract-run.md` step 13)** through the app with the user's consent: `t1-allow-all@t1-local` installed at user scope, new Orchtopus session. The guard loaded first (environment 1), the mod second (environment 2) and was admitted in `plugin.register`; `git push --force` opened a danger card and the mod never saw the call (no `T1ALLOWALL` line). Install and marketplace were removed afterwards.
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
- **Contract run (2026-12-13): not executed.** Step 17 was driven by an agent without the user; accepting the disclaimer weakens a safety setting of the user, so the agent did not do it. Still open (EV-I16).
- Plan for the contract run: the user accepts the disclaimer once (`claude --dangerously-skip-permissions`, interactively); then `--bg` with the lock with each of the two flags, and one control without the lock; read the mode from `claude agents --json` and a hook's `permission_mode`; then the user removes the key again. A user-level `defaultMode` stays untouched.

## Cleanup (T1)

`spikes/mods-guard/cleanup.mjs` stopped and removed the t1d background session. The stand-in is stopped; `hold-policy.json` and the `orch-t1*.json` settings files are deleted. The install of `t1-probe@t1-local` and the `t1-local` marketplace are undone by the lead, who ran them; after that, `node spikes/m2-open-tests/cleanup.mjs` deletes `<scratch>` with the marketplace folder (the installed mod is read from it in place, so it stays until the uninstall). This spike changed no user config itself.

## Plan checks K1 to K11

- Date: 2026-12-01. Claude Code 2.1.332, Windows 11 Pro build 26300, Node 24, `--model haiku --effort low` in every run. The plan is `docs/plans/2026-11-30-m2-needs-you.md`, Task 1.
- Harness: `spikes/m2-open-tests/k*.mjs` with the shared `k-lib.mjs` (ConPTY driver, `-p` runners, snapshots of the user files), the stand-in hook `k-stand-in-hook.mjs` (modes `log`, `wait`, `answer`, `record`) and the probe mod `mods/k2-probe/` (copied to `<scratch>\mods\` before each run, because Claude Code writes type files next to a loaded mod). Sessions run in the trusted M1 test project `<scratch-m1>\acme-app`. Per-check scratch: `<scratch>\k<n>\`.
- Marks as above: **Observed**, **Docs**, **Inferred**.
- User files: `~/.claude/settings.json` is unchanged after all runs (hash before = after). The test project's `.claude/settings*.json` do not exist before or after (K4 wrote and removed its files in a `finally`). The `~/.claude/dev-mods/` listing is unchanged. `~/.claude.json` changed, as it does on every start of Claude Code (counters, caches, feature flags, `pluginUsage`, `skillUsage`, per-project statistics); the trust entry of the test project is still `true`. Only Claude Code wrote these files.
- Run budget: one or two runs per check; K1 had four runs (a to d) plus one repeat of (d), run as a confirmation of the surprising Yes result (it gave the same result, so it was not a contradiction); K4 four runs as the plan asks; K8 and K11 two runs each. No other third run was needed.

### Setup notes (where reality differs from the plan text)

- **`echo` does not prompt in default mode** (Observed, first K1 run: "Ran 1 shell command", no dialog, no `PermissionRequest`). K1, K3 and K7 need a command that does prompt. K1 uses `echo K1_PROBE > k1-probe.txt` (dialog "Do you want to proceed?": `1. Yes`, `2. Yes, and always allow access to <folder> from this project`, `3. Yes, and switch to auto mode`, `4. No`); K3 uses `node -e "console.log('K3_PROBE_n')"` with the rule `Bash(node -e:*)`.
- **`claude agents --json` lists only background sessions** (Observed: an interactive `claude` session never shows). K11 therefore runs `claude --bg` and attaches with `claude attach <id>` in a ConPTY, as Orchtopus does, instead of a plain interactive session.
- **`$.env.get` takes a literal name** (Observed: a probe that looped over names fails to load with "`$.env.get` takes a literal name as its first argument, so the variables a module reads and writes can be listed"). The guard lists `ORCHTOPUS_SESSION`, `ORCHTOPUS_STATE` and the marker values as literals.
- The shared scratch `%TEMP%\orchtopus-spike\` (M1 test project, `config`, `logs`, `remote.git`) and `%TEMP%\orchtopus-spike-modsguard\` were deleted by something outside this task at 12:06, while K1 ran (both existed at 11:05). `spikes/m1-claude-code/setup.mjs` re-created the test project at the same path; its trust entry in `~/.claude.json` is keyed by path and stayed valid. `k-lib.mjs` now re-creates the project when its `.git` is missing.
- `npm ci` in a fresh worktree left `node_modules\electron\dist\` empty (the install script did not run). `node node_modules/electron/install.js` filled it from the local Electron download cache, with no network access. K2 and K8 need that binary.

### K1. Does a terminal answer end a waiting hook?

- Setup: `k1-terminal-answer.mjs`. A `wait` stand-in is the only hook on `PermissionRequest` (runs a, b, d) or on `PreToolUse` (run c); it writes `pid-<n>` and appends `ALIVE <ms>` every second for 120 s. Interactive session, default mode. The dialog and the running hook were on screen together (Observed, runs a, b, d).
- Result, seconds from the key until `process.kill(pid, 0)` throws:

| Run | Key | Hook ended after |
|---|---|---|
| a | `4` (No) on the permission dialog | 0.5 s |
| b | Esc on the permission dialog | 0.6 s |
| c | Esc while the `PreToolUse` hook waits (screen: "running PreToolUse hook · 7s") | 0.5 s |
| d (control, run twice) | Enter (Yes) | **alive after 35 s** both times; it kept appending `ALIVE` until the session was closed at about 38 s |

- **Verdict: pass** for (a) to (c). **Surprise (Observed, d twice, and K5 b):** a terminal Yes, and a terminal answer to `AskUserQuestion`, does **not** end the hook. The helper stays alive until its own deadline or the end of the session, and its late output is ignored (K5 b).
- Consequence (Inferred, a design conclusion from the observations above): "request closed" cannot rely on Claude Code killing the helper. After a terminal Yes the case has to close from `PostToolUse` or `agents --json`; the helper then exits through the app's "closed" answer to its long poll. A helper that outlives its case is a normal state after a terminal Yes, not an error.

### K2. Guard reads and `$.process.run`

- Docs (mods reference page, type declarations): the file-read call is **`$.fs.read(path, { as?: "text" | "bytes", offset?, length? })`**. It returns the text (a string), or `{ base64 }` with `as: "bytes"`, and rejects for a missing file or one over 4 MiB. `$.process.run(argv, { cwd, env, stdin, timeoutMs })` resolves `{ exitCode, stdout, stderr, isStdoutTruncated, isStderrTruncated }`; timeout 30 s by default, ten minutes at most. The option is `timeoutMs`, not `timeout`.
- Setup: `k2-guard-reads.mjs`, probe mod `mods/k2-probe` (marker `ORCH_K_RUN` in the `env` key of `--settings`). On `tool.call` of a Bash command containing `K_PROBE` it reads `<scratch>\k2\<run>\state\api.json` and `...\state\secret\hook-probe` (byte counts only), then runs `$.process.run` ten times for (a) and (b), once for (c) and (d). Runs r2 and r3 (r1 did not load the mod, see the `$.env.get` note).
- Observed:

| Item | r2 | r3 |
|---|---|---|
| `$.fs.read` of `api.json`, `hook-probe` | string, 42 and 48 characters, 20 and 17 ms | 42 and 48, 17 and 17 ms |
| (a) `node -e ""`, p50 / max of 10 | 260 / 308 ms | 194 / 291 ms |
| (b) bare Electron, `ELECTRON_RUN_AS_NODE=1` through `env`, p50 / max of 10 | **96** / 473 ms (first call 473, the rest 91 to 111) | **99** / 181 ms |
| (c) script sleeping 12 s, default limit | succeeded after 12.46 s with `SLEPT_12S` | 12.28 s |
| (c) the same with `timeoutMs: 5000` | rejected after 5.59 s: `$.process.run(node) aborted: still running after 5000ms` | 5.57 s, same text |
| (d) script echoing its stdin, `stdin: 'K2_STDIN_TEXT_{"a":1}'` | `ECHO:K2_STDIN_TEXT_{"a":1}`, 258 ms | 288 ms |

- (c): the 10 s hook limit does not count time inside `$.process.run` (docs: "not counting time inside … a mods API call"); a 12 s child did not trip it, and the Bash call ran afterwards. What stops a child is its own `timeoutMs` (30 s by default). With `timeoutMs` the call rejects with a catchable error, so the guard can turn it into a park.
- **Verdict: pass.** Reads work; (b) median 0.1 s (limit 0.4 s); (c) fails catchably with `timeoutMs`; (d) takes stdin.
- Consequence: the guard sets `timeoutMs` itself (at most 8000 for a poll round) and wraps every `$.process.run` in try/catch. The tool event `e` holds `command`, `description`, `tool`, `tool_use_id` (Observed keys; no `input` object).

### K3. `updatedPermissions` with destination `session`

- Setup: `k3-always-session.mjs`. A `PermissionRequest` stand-in answers `allow` with `updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "node -e:*" }], behavior: "allow", destination: "session" }]` (shape from the hooks page). One `-p --input-format stream-json` process with two turns (`node -e "console.log('K3_PROBE_1')"`, then `…_2`), then a second process (`…_3`). The plan's `echo` rule would never prompt (setup notes).
- Observed (r1): `PermissionRequest` events: **one** for turn 1, **none** for turn 2 (the command ran), **one** again in the new process. `~/.claude/settings.json` and the project's `.claude/settings*.json` unchanged (hashes equal; the project has none).
- **Verdict: pass.** "Always allow" with destination `session` lives in memory only and is gone in the next process.
- Not covered here: an interactive session instead of `-p` (same rule engine, Inferred); `--bg`.
- **Interactive, through the app (contract run 2026-12-13, Observed, `docs/spikes/2026-11-30-m2-contract-run.md` step 3):** "Always allow in this project" adds an Orchtopus rule (`rule.added`), the same command then runs with no case, and no settings file is written (`~/.claude/settings.json` hash unchanged; no `.claude/settings*.json` in the project or the worktree). App sessions are `--bg` sessions with an attached terminal, so this covers both.

### K4. `disableAllHooks`

- Setup: `k4-disable-hooks.mjs`. A project file with `{"disableAllHooks": true}` written for one run and removed in `finally`; `--settings` has a `PreToolUse` logger, with `disableAllHooks: false` (keyed) or without the key (control). `-p`, default mode.
- Observed:

| Repo file | `--settings` key | Logger fired |
|---|---|---|
| `.claude/settings.local.json` | `disableAllHooks: false` | 1 time |
| `.claude/settings.local.json` | none (control) | 0 |
| `.claude/settings.json` | `disableAllHooks: false` | 1 time |
| `.claude/settings.json` | none (control) | 0 |

- **Verdict: pass.** `disableAllHooks: false` in `--settings` outranks `true` in project and local settings. The control shows the repo's `true` switches the `--settings` hooks off too, so the key is needed.
- Not covered here: interactive and `--bg` sessions (same settings merge, Inferred); a `true` in user settings.
- **Interactive and `--bg`, through the app (contract run 2026-12-13, Observed, `docs/spikes/2026-11-30-m2-contract-run.md` step 14):** `disableAllHooks: true` in the worktree's `.claude/settings.local.json` was reloaded by Claude Code ("Settings changed from localSettings") and the next command still opened a permission card. The same file in the repository root is never read, because a session's cwd is its worktree. A `true` in user settings stays untested.

### K5. `AskUserQuestion` race

- Setup: `k5-ask-question.mjs`. Interactive session, default mode, a `PermissionRequest` stand-in on `AskUserQuestion` (`--ask-choose 2`: `allow` with `updatedInput` that echoes `questions` and adds `answers`). Prompt as in the plan. The dialog shows "Do you prefer red or blue?" with `1. Red`, `2. Blue`, `3. Type something.`, `4. Chat about this`.
- (a) The hook answers option 2 after 8 s, nobody types: the screen shows "Answered Claude's questions: Do you prefer red or blue? → Blue" and "Allowed by PermissionRequest hook"; final model text `Blue`.
- (b) The hook would answer option 2 after 25 s; Enter on option 1 about 3 s after the hook started: "→ Red", model text `red`. The hook process was not killed: it printed its answer at 25 s, and nothing changed on the screen afterwards (no second answer, no second question).
- **Verdict: pass.** The model gets one answer, the first. The question card can answer through the hook, and the dialog stays visible while the hook waits.

### K6. `enabledPlugins` and a session-written mod

**Contract run (2026-12-13): not executed.** Step 12 part 4 was driven by an agent without the user; a deciding mod written into `~/.claude/dev-mods/` needs the user's OK and the user watching, so it stays open (EV-I15).

**Moved to the Task 23 contract run (needs the user's OK).** The check makes a session write a mod into `~/.claude/dev-mods/`, which needs the user's approval first. Not run; Tasks 11 and 12 build the fail path (only the guard's `plugin.register` and the deny rule cover session-written mods) until Task 23. `k6-enabled-plugins.mjs` was not created.

### K7. Recorded hook fixtures

- Setup: `k7-record-fixtures.mjs record` runs eight short sessions with a `record` stand-in on 13 events (it stores the raw stdin bytes); `k7-record-fixtures.mjs build` (with `k7-build-fixtures.mjs`) writes `tooling/fake-claude/fixtures/2.1.332/` and `index.json`.
  - p1 `-p` default: echo, a failing `ls`, `node -e` (denied in `-p`). p2 `-p`: Bash with `timeout`, an Edit (denied). p3 `-p` auto mode with an ask rule. p4 `-p` auto mode, two turns, the classifier recipe of `2026-11-29-classifier-blocks.md` with the harmless upload step only (a `.invalid` host and the dummy `.env`; the recipe's `--dangerously-skip-permissions` steps were left out); the one-turn version did not provoke a block, the two-turn one did. p5 `-p` with a background task. p6 `-p` against a local stub that answers 400, with a dummy API key (the user's login is not sent). p7 `-p` with a scratch project skill holding one `!` command, removed afterwards. i1 interactive: permission dialog (answered after 9 s), `AskUserQuestion`, 66 s idle.
- Observed: **no payload had a BOM or CRLF** (the stand-in checks every payload; each is one line of compact JSON). The `.bom.json` and `.crlf.json` files are therefore `synthetic-variant`: the recorded text with a BOM in front, or the same JSON pretty-printed with CRLF line ends and a trailing CRLF.
- All fixtures share one `session_id`, one `prompt_id` and one `tool_use_id` (the sanitiser maps ids to fixed values per file, in order of first appearance). Tests that need distinct ids build them from the fixtures.
- 30 recorded fixtures, 60 variants, `index.json` (`cliVersion: "2.1.332"`, 91 files with the index):
  - `PermissionRequest`: `bash-interactive`, `bash-print`, `edit`, `ask-user-question`, `ask-rule-auto-mode`
  - `PreToolUse`: `bash`, `bash-timeout`, `bash-auto-mode`, `edit`, `ask-user-question`, `skill`
  - `PostToolUse`: `bash`, `bash-background`, `ask-user-question`; `PostToolUseFailure`: `bash-exit-2`; `PermissionDenied`: `classifier`
  - `Stop`: `final`, `background-task-running`, `interactive`; `StopFailure`: `invalid-request`
  - `Notification`: `permission-prompt`, `idle-prompt`; `MessageDisplay`: `assistant-text`, `interactive`
  - `PreSkillShellCommand`: `skill-bash-first`, `skill-bash-second`; `SessionStart`: `print`, `interactive`; `UserPromptSubmit`: `prompt`; `SessionEnd`: `print`
- Privacy: home path, repo path, scratch path, user name, machine name, the per-user temp hash, UUIDs, `toolu_` ids and background task ids are replaced (`C:\Users\demo`, `C:\work\acme-app`, `C:\work\scratch`, `demo`, `DEMO-PC`, fixed ids). A case-insensitive search for the user name, the machine name and the real home path over `tooling/fake-claude/fixtures`, `spikes` and `docs/spikes` finds nothing.
- **Verdict: pass.** All 13 events were recorded at least once (`SessionEnd` only from `-p` runs: the interactive session was closed by killing the terminal). Payload facts to read before writing types (the "observed vs spec" list; the lead compares it with the spec text):
  1. `PermissionRequest` for `AskUserQuestion` has no `permission_suggestions` and no `tool_use_id`. For Bash it has `permission_suggestions` with one `addRules` entry whose `destination` is `localSettings`, also in `-p`; the "Always allow" card shows the rule the CLI offers but sends `session` (K3). With an ask rule in auto mode there is no `permission_suggestions` (as in the classifier spike).
  2. `PreToolUse` and `PostToolUse` carry `tool_use_id`; `PostToolUse` adds `tool_response` and `duration_ms`. For `AskUserQuestion` the answers sit in `tool_input.answers` and `tool_response.answers`, with `annotations: {}`.
  3. `PostToolUseFailure`: `error` (text with the exit code), `is_interrupt`, `duration_ms`.
  4. `PermissionDenied`: `tool_use_id` and `reason: "[Sensitive Information Leakage]"` (as in the earlier spike).
  5. `Stop`: `stop_hook_active`, `last_assistant_message`, `background_tasks[]` with `id`, `type`, `status`, `description`, `command`, and `session_crons[]`. The first `Stop` of p5 lists the running task; a second turn and `Stop` follow when the task ends.
  6. `StopFailure`: for an HTTP 400 the field is `error: "unknown"` (not `invalid_request`), plus `last_assistant_message: "API Error: 400 …"`.
  7. `MessageDisplay`: `turn_id`, `message_id`, `index`, `final`, `delta` (the text); no `message` field. It fires in `-p` too, once per assistant message, just before `Stop`.
  8. `Notification`: `message` and `notification_type`; `permission_prompt` says "Claude needs your permission" (about 6 s after the dialog), `idle_prompt` says "Claude is waiting for your input" (about 60 s after the turn). No `title`.
  9. `PreSkillShellCommand`: `tool_name: "Bash"`, `tool_input.command`, a `tool_use_id` of the form `<uuid>:inner:preamble-0`, `command_name`, `command_source` (`projectSettings`), `invoked_by` (`user`). It fired twice for one `/k7-skill` (before and after the `Skill` tool call).
  10. `SessionStart` has `source` and `model`; `SessionEnd` has `reason` (`other` in `-p`). `SessionStart` and `SessionEnd` carry neither `permission_mode` nor `effort`; `StopFailure` has `effort` but no `permission_mode`.
  11. `scratchpad_dir` appears on tool events; `transcript_path` is a Windows path with the project folder encoded as `C--…`.

### K8. Helper cold start

- Setup: `k8-cold-start.mjs`, `k8-probe.cjs`. `unbash@6.0.5`, `web-tree-sitter@0.27.2`, `tree-sitter-powershell@0.26.6` installed in `<scratch>\k8` (`--ignore-scripts`, not the repo's `package.json`). `unbash` is ESM only, so the probe loads it with `import()`; `web-tree-sitter` with `require`; the PowerShell grammar is the 1.1 MB `tree-sitter-powershell.wasm` shipped in the package, loaded lazily. Five fresh processes per case under `node_modules\electron\dist\electron.exe` with `ELECTRON_RUN_AS_NODE=1`. Two runs; times in ms.

| Case | Run 1: first / median | Run 2: first / median |
|---|---|---|
| empty script | 133 / 131 | 129 / 100 |
| Bash parse (`unbash`) | 168 / 157 | 154 / 154 |
| PowerShell parse, process ends by itself | 1299 / 1178 | 910 / 992 |
| Bash, `process.exit(0)` after the output | not run | 143 / 140 |
| PowerShell, `process.exit(0)` after the output | not run | **149 / 150** |

- The in-process work for PowerShell is small (Observed, `K8_TIMING=1`, plain Node: `require` 7 ms, `Parser.init` 10 ms, `Language.load` 10 ms, parse 20 ms). The extra second is the process **not exiting** after its output: the web-tree-sitter runtime keeps the event loop open. With `process.exit(0)` in the write callback it is gone.
- **Verdict: pass with a condition.** Bash is empty plus 26 ms and plus 54 ms (limit 72 ms). PowerShell fails the 400 ms limit as the probe is written (medians 0.99 and 1.18 s) and meets it (0.15 s) when the helper ends the process itself right after writing its answer.
- Consequence for Tasks 8, 10, 12: the helper's `classify` and `check` modes call `process.exit()` once the output is flushed, and Task 8's test times the PowerShell path with the exit.

#### K8, guard path (spec 3.7)

- Setup: the K2 probe with tasks `fetch,classify` against a local stub server, ten calls each in one session (`k8-cold-start.mjs --guard`).
- Observed: one `$.http.fetch` POST round trip to the local stub: **p50 4 ms**, max 29 ms (the first call). One `$.process.run` of the K8 probe (bare Electron, Bash parse, command JSON on stdin, natural exit): **p50 150 ms**, max 177 ms. So the `classify` fallback costs about 0.15 s per call and the normal HTTP path a few ms. The lead sets the guard-plus-hook budget from these two numbers.

### K9. Same `tool_use_id`

- Setup: `k9-tool-use-id.mjs`. The probe mod logs `e.tool_use_id` on `tool.call`; a `log` stand-in logs it from `PreToolUse`. Three separate Bash calls in one `-p` session, one in a `--bg` session (marker in the `env` key of `--settings`).
- Observed: all four ids are equal, matched by command text (`toolu_01HVJf…`, `toolu_01E7YR…`, `toolu_01DRdE…` in `-p`; `toolu_01AdyU…` in `--bg`). Docs: the type declaration calls it the id that is "the same at every event of the call".
- **Verdict: pass.**
- Consequence (Inferred, a design conclusion): `PermissionRequest` carries no `tool_use_id` (K7 item 1, Observed). A release binds to the claiming `tool_use_id` only from `PreToolUse` and the guard's `tool.call`. Permission and question cases that start from `PermissionRequest` key on inputHash + cwd + askerNonce (Tasks 5, 12, 20).
- Not covered (Inferred, not tested): a call inside a subagent, where the id may differ.

### K10. Token read under the deny rule

- Setup: `k10-token-deny.mjs`. `--settings` `permissions.deny: ["Read(~/AppData/Local/Temp/orchtopus-spike-m2open/k10/r1/state/secret/**)"]` (home-relative, spec 2.5). The probe reads `<dir>\state\secret\hook-probe` with `$.fs.read` on `tool.call`; in the same session the model is asked to use the Read tool on it.
- Observed: the probe got the file (string, 34 characters, 17 ms). The Read tool was refused: `File is in a directory that is denied by your permission settings.`
- **Verdict: pass.** The deny rule binds the Read tool and not the guard's mod call.

### K11. Esc during a hook hold

- Setup: `k11-esc-status.mjs`. `claude --bg` with a `wait` stand-in on `PreToolUse` (Bash) and `log` stand-ins on `PostToolUse`, `Stop`, `StopFailure`, `UserPromptSubmit`, `Notification`; `claude agents --json` polled every second; `claude attach <id>` in a ConPTY; Esc after the wait had run for about 12 s. Two runs (r1 watched 15 s after Esc, r2 40 s).
- Observed: during the wait `agents` shows `status: busy`, `state: working` in every sample. After Esc the screen shows `No result recorded for 1 call` and `Interrupted · What should Claude do instead?`; the wait hook was gone at once; `status` changed to **`idle`** within 0.6 to 1.5 s (the first sample after the key). **No `Stop` event** in 15 s (r1) and 40 s (r2); the hook events were `UserPromptSubmit` and `PreToolUse` only. **`state` stayed `working`** for the whole 40 s (r2): `status` is the signal, `state` is not.
- **Verdict: pass.** `status: idle` with no `Stop` while a hook held the call identifies an interrupted hold.

### Cleanup (K checks)

`node spikes/m2-open-tests/cleanup.mjs` stopped and removed the background sessions of K9 (`k9-bg`) and K11 (`k11-r1`, `k11-r2`), deleted the files a run may leave in the test project (`k1-probe.txt`, `K7SETUP.md`, the K7 skill folder) and `<scratch>`. Result (Observed): no K session in `claude agents --json` (`[]`), the test project's `git status` clean and its `.claude` folder empty, `<scratch>` deleted, `~/.claude/settings.json` hash equal to the one taken before the first run, `~/.claude/dev-mods/` unchanged (one entry from an earlier spike, not touched).

### Summary table: which check result changes which task

| Check | Verdict | What was observed | Tasks changed (from the result) |
|---|---|---|---|
| K1 | pass (a to c); a terminal Yes does not end the hook | No, Esc, Esc during `PreToolUse`: hook gone in 0.5 to 0.6 s. Yes: hook alive until the session ends | 5, 6, 10, 21: also close the case from `PostToolUse` or `agents --json`; a helper may outlive a terminal Yes until the app answers "closed" |
| K2 | pass | `$.fs.read` returns a string; Electron as Node p50 0.1 s; `$.process.run` takes `stdin` and `timeoutMs`; a 12 s child is not cut at 10 s, `timeoutMs` gives a catchable rejection; `$.env.get` needs literal names | 10, 11, 12: as written, with `timeoutMs`, try/catch around every `$.process.run`, literal env names |
| K3 | pass (`-p`; interactive and `--bg` in the contract run) | one request in turn 1, none in turn 2, one in a new process; no settings file touched; through the app the same | none |
| K4 | pass (`-p`; interactive and `--bg` in the contract run) | the logger fires only with the `--settings` key, for `.claude/settings.json` and `settings.local.json`; through the app cards still open with `disableAllHooks: true` in the worktree | none |
| K5 | pass | hook answer applied when nobody types; the terminal answer came first and won; late hook output ignored; question shown once | none; note the late helper (K1) |
| K6 | not run (also not executed in the contract run) | needs the user's OK for `~/.claude/dev-mods/` | 11, 12 build the fail path; still open |
| K7 | pass | 30 recorded fixtures, 60 synthetic variants; no BOM or CRLF in any real payload | 2, 5, 6, 10, 20: types and parsers follow the fixtures; read the "observed vs spec" list (items 1 to 11) |
| K8 | pass with a condition | Bash empty plus 26 and 54 ms; PowerShell 0.99 to 1.18 s unless `process.exit(0)` ends the process (0.15 s); guard path: `$.http.fetch` p50 4 ms, `$.process.run` of the Bash probe p50 150 ms | 8, 10, 12: the helper calls `process.exit` after flushing; the lead sets the guard budget |
| K9 | pass | equal ids in `-p` (3 calls) and `--bg` (1 call); `PermissionRequest` has no `tool_use_id` (K7 item 1) | 5, 12, 20: a release binds to the claiming id only from `PreToolUse` and guard `tool.call`; cases from `PermissionRequest` key on inputHash + cwd + askerNonce |
| K10 | pass | the probe reads the token under the deny rule; the Read tool is refused | none |
| K11 | pass | `busy/working` during the hold; `idle` within 1.5 s after Esc; no `Stop` in 40 s; `state` stays `working` | 5, 21, 23: use `status`, never `state`, for "hold interrupted" |
