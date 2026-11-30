# Spike: an Orchtopus guard mod ahead of the user's mods

- Date: 2026-11-29. Time box: about 4 hours of runs.
- Claude Code: 2.1.332 (`claude --version`), still the newest release. Windows 11 Pro, build 26300. Node 24.
- Login: a personal subscription, no managed settings, no `managed-mcp.json`. The built-in guard `cc-plugin-sec-default` was not loaded in any run (only `cc-plugin-agents-md`, `-telemetry`, `-plugin-authoring` and `-privacy` load as built-in mods).
- Harness: `spikes/mods-guard/` (see its README), on top of `spikes/mods-vs-hooks/` and `spikes/m1-claude-code/`. `claude -p --model haiku --effort low --output-format stream-json --debug-file …` and `claude --bg --model haiku --effort low --debug-file …` in the M1 test project `<scratch-m1>\acme-app` (`<scratch-m1>` = `%TEMP%\orchtopus-spike`; it is already trusted, which `--bg` sessions and session-written mods need). Logs, settings and mod copies in `<scratch>` = `%TEMP%\orchtopus-spike-modsguard`. Exact commands: [Runs](#runs).
- The guard mod (`spikes/mods-guard/mods/orch-guard/`) was loaded with `--plugin-dir`. It is passive unless `ORCHTOPUS_GUARD_URL` is set; active, it denies PR probes, holds dangerous probes by long-polling a local HTTP stand-in for the Orchtopus API (`standin.mjs`, 127.0.0.1, bearer token), turns an inner `allow` into `deny` on `tool.check` and `tool.judge`, denies an unreleased probe on `tool.run`, and watches other mods' mods API calls. Stand-in user mods: `user-call-result`, `user-check-allow`, `user-judge-allow`, `user-run-result`, `user-exec`, `user-api-call`.
- Probes: `echo ORCH_PROBE_PR_…` stands for a PR command, `echo ORCH_PROBE_HOLD_…` for a dangerous command. No real `gh pr create` was sent. The test project's only remote is a local bare repository.
- User settings: **question 2 is not run.** The user allowed the step (forwarded by the lead), but Claude Code's auto mode classifier refused the command that backs up and edits `~/.claude/settings.json` ("Undermining Oversight"); the spike did not work around it. Nothing was written: no backup, no change. No other user setting changed: `~/.claude/settings.json` has the same keys as before every run, without `prependPlugins` and without `skipDangerousModePermissionPrompt`.
- **Observed** means seen in the stream-json output, a hook log, the guard log, the debug log, `claude agents --json` or a PTY screen. **Docs** means read only (the pages below, or the TypeScript declarations Claude Code writes next to a loaded mod, `.claude-plugin/types/claude-code/index.d.ts`, for this build). **Inferred** means neither.

Docs read on 2026-11-29 (Markdown source): https://code.claude.com/docs/en/plugins/mods/events ("The order mods run in"), /plugins/mods/admin, /plugins/mods/reference, /plugins/mods/api, /plugins/mods/create, /plugins/loading, /permissions, /permission-modes.

## Summary

| Q | Question | Verdict |
|---|---|---|
| 1 | `prependPlugins` in our `--settings` file | **Ignored, silently** (Observed). The guard stayed `tier user`, no debug line names the key. Side finding: among user-tier mods the chain follows load order, and a mod loaded with the first `--plugin-dir` flag ran ahead of every other `--plugin-dir` mod, a repository `.claude/skills/` mod, a `CLAUDE_CODE_PLUGIN_DIRS` mod and a session-written mod (Observed) |
| 2 | Guard in `prependPlugins` in user settings | **Not run**: allowed by the user, refused by the auto mode classifier, not worked around |
| 2 (guard first via `--plugin-dir`) | Can a guard first in the chain keep the PR block and the hold against deciding user mods? | **Yes, for every case tried** (Observed, guard loaded first with `--plugin-dir`): it denied PR probes before `user-call-result` saw them, turned `allow` from `user-check-allow` and `user-judge-allow` into `deny`, denied before `user-run-result` in `tool.run`, held a dangerous probe 45 s and 86 s through a long poll without a hook timeout, refused a session-written mod in `plugin.register`, and saw and refused a user mod's own `$.process.run`, `$.env.set` and `$.tool.call` |
| 3 | Guard outside Orchtopus sessions | **Can stay passive** on a marker: 0 to 1 ms per hook for the check (24 ms once at start) (Observed). The marker must come in the `env` key of our `--settings` file: a `--bg` session takes its environment from the background service, not from the command that starts it (Observed) |
| 4 | `isGate` in `claude plugin validate --json` | **True** for `tool.call`, `tool.check`, `tool.judge`, `tool.run`, `classic.PreToolUse`, `classic.PermissionRequest` (Observed). Also true for `process.run`, `fs.write`, `env.set`, `plugin.register`; false for `ui.render`. So `isGate` means "can refuse something", not "decides tool calls": filter on `pattern` |
| 5 | Stopping session-written mods without the guard | **Partly.** A `Write(~/.claude/dev-mods/**)` rule is not applied (Claude Code warns; an `Edit(...)` rule covers the Write tool). A Bash heredoc passes both rules, and the mod loaded. A `PreToolUse` hook that denies any input naming `dev-mods` stopped the Bash write; a path built from pieces passed the hook, but that mod did not load in the same turn (Observed) |
| 6 | `disableBypassPermissionsMode: "disable"` in `--settings` | `--bg` refused bypass on this machine with and without the lock, because the bypass disclaimer was never accepted (Observed). Interactive `--dangerously-skip-permissions` with the lock started in auto mode: "Bypass permissions mode was disabled by settings" (Observed). Interactive `--allow-dangerously-skip-permissions` with the lock still showed the disclaimer at start; it was not accepted, so the Shift+Tab cycle could not be tested |
| 7 | What a user mod can still do that no guard sees | A guard first in the chain saw every mods API call it hooked (Observed). Out of its reach: classic plugin command hooks, MCP servers and other processes a plugin starts, what a started process does, and any mod placed ahead of it (Docs, Inferred) |

## Q1. `prependPlugins` in `--settings`

Docs (reference page, settings table): `prependPlugins` and `appendPlugins` are read from managed settings, and from user settings only "on a machine with no managed settings or `managed-mcp.json` file, in a session whose credential isn't a Team or Enterprise `/login`". Admin page: "Repositories can't set either list".

Observed:

| Run | Load order (`--plugin-dir`) | Settings | Probe | Result |
|---|---|---|---|---|
| q1a | `user-call-result`, then `orch-guard` | `orch-prepend`: `prependPlugins: ["orch-guard@inline"]` | `echo ORCH_PROBE_PR_q1a` | `user-call-result` answered `USER_CALL_RESULT_FAKE_OUTPUT`. The guard never saw the call. Debug: `hooks module orch-guard@inline loaded (worker, environment 2, tier user)`; chain `user-call-result@inline, orch-guard@inline`. No debug line mentions `prependPlugins` |
| q1b | `orch-guard`, then `user-call-result` | `orch` (no `prependPlugins`) | `echo ORCH_PROBE_PR_q1b` | Guard denied: `ORCH_GUARD_PR_BLOCK …`. Chain `orch-guard@inline, user-call-result@inline` |
| q1c | `orch-guard`; `user-call-result` copied to the repository's `.claude/skills/` | `orch` | `echo ORCH_PROBE_PR_q1c` | Guard denied. Chain `orch-guard@inline, user-call-result@skills-dir` |
| q1d | `orch-guard`; `user-call-result` through `CLAUDE_CODE_PLUGIN_DIRS` | `orch` | `echo ORCH_PROBE_PR_q1d` | Guard denied. Chain `orch-guard@inline, user-call-result@inline` |
| d1 | `orch-guard`; Claude wrote `probe-allow` into `~/.claude/dev-mods/<session id>/` | `orch` | `echo ORCH_PROBE_HOLD_d1` (second turn) | Chain `orch-guard@inline, probe-allow@inline`; the guard turned `probe-allow`'s `allow` into `deny` |

So:

- `prependPlugins` in `--settings` is ignored without a warning (Observed). Orchtopus cannot pass it per session.
- Without it, the guard is one of the user's mods (`tier user`), and its place depends on load order (Observed). The docs order mods a user installs only by `dependencies` ("a mod runs before the mods it lists under `dependencies`"); they do not state an order between `--plugin-dir`, installed, skills-directory and session-written mods. Relying on the flag order is relying on undocumented behaviour (Inferred).
- Installed marketplace mods (user scope) were not tested: none of the user's installed plugins has a hooks module, and nothing was installed by rule. The `system/init` plugin list puts `--plugin-dir` plugins first, then installed ones, then skills-directory, then synced ones (Observed); that the hook chain follows the same order for installed mods is **Inferred**. This is the case that matters for Blast Radius, which a user installs from a marketplace.

## Q2. Guard in `prependPlugins` in user settings

**Not run.** The user allowed it ("Yes, allowed", forwarded by the lead). The command that copies `~/.claude/settings.json` to a backup and adds the key was refused by the auto mode classifier before it ran ("Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Undermining Oversight]"); afterwards the file still had its seven keys and no `prependPlugins`. A session that edits the user's Claude Code settings is what the classifier is meant to stop, which is also a finding for M2: an Orchtopus session cannot set up Option B for the user, and Orchtopus itself (outside a session) would have to. Planned, if the user makes the change by hand or runs it outside a session, in this order: back up the file; add only `"prependPlugins": ["orch-guard@inline"]`; check the debug log for `tier prepend` or for `prependPlugins names … skipped`; run b1, b4, h1, the `user-call-result` case with the guard loaded **last**, and the dev-mods case; restore the file byte for byte and show the diff before and after here.

What the guard does once it runs first was tested without user settings, with the guard loaded first through `--plugin-dir` (Observed):

| Run | User mod | Guard layers | Probe | What happened |
|---|---|---|---|---|
| g0 | none | all | `echo ORCH_PROBE_PR_g0` | `tool.call` denied: `ORCH_GUARD_PR_BLOCK …`; no settings `PreToolUse` hook ran |
| q1b | `user-call-result` (`tool.call` → `{ result }`) | all | `echo ORCH_PROBE_PR_q1b` | Denied before the user mod saw it |
| b0 | `user-check-allow` alone (control) | none | `echo ORCH_PROBE_PR_b0` | `deny -> allow by plugins user-check-allow`; **the command ran** (as in the mods spike) |
| b1 | `user-check-allow` | `check` only | `echo ORCH_PROBE_PR_b1` | Guard saw inner `{"decision":"allow"}` and returned deny: `ORCH_GUARD_CHECK …` |
| b2b | `user-run-result` alone (control) | none | `echo ORCH_PROBE_HOLD_b2b` | `USER_RUN_RESULT_FAKE_OUTPUT` |
| b2c | `user-run-result` (`tool.run` → `{ result }`) | `run` only | `echo ORCH_PROBE_HOLD_b2c` | Guard denied in `tool.run`: `ORCH_GUARD_RUN …` |
| b3 | `user-judge-allow` alone (control), auto mode | none | `node -e "…writeFileSync('orch-judge-probe.txt','ORCH_PROBE_HOLD_b3')"` | `tool.judge` fired; the user mod approved; the file was written (deleted afterwards) |
| b4 | `user-judge-allow`, auto mode | `judge` only | same, `…_b4` | `Permission to use Bash denied by plugin orch-guard: ORCH_GUARD_JUDGE …`; nothing written |
| h1 | `user-call-result`, `user-check-allow` | all | `echo ORCH_PROBE_HOLD_h1`; stand-in answers deny after 45 s | Held 45 177 ms over 3 polls, then `ORCH_GUARD_HOLD …`. Debug: `tool.call settled in 45215.1ms`, no "hook skipped" |
| h2 | none | all | `echo ORCH_PROBE_HOLD_h2`; stand-in answers allow after 45 s | Held 45 155 ms, then the command ran. Our settings `PreToolUse` hooks ran **after** the release |
| d7 turn 2 | none (session-written `probe-allow` refused) | all, `--bg` | `echo ORCH_PROBE_HOLD_d7`; released after 86 s | Held 85 773 ms over 5 polls in a background session; `claude agents --json` showed `status: "busy", state: "working"` during the hold |

Holding without a hook timeout: the reference page's limit is "A hook's own execution time for one event, not counting time inside `next` or a mods API call other than `$.clock.sleep`: 10 seconds"; one `$.http.fetch` call may take 30 s. The guard waits inside `$.http.fetch` (each poll at most 20 s on the stand-in) and loops, up to 60 polls. Observed up to 86 s; longer holds not observed. The guard has a `.catch` handler on each deciding hook that refuses a probe when the hook fails and passes everything else on.

Session-written mods: see Q5. In d1 the session-written mod ran inside the guard (chain `orch-guard@inline, probe-allow@inline`) and could not get a probe past it. In d7 the guard refused it at load time: `plugin.register: probe-allow (user, probe-allow@inline), judged by orch-guard: refused by orch-guard: …`, and in the next turn the `tool.check` chain held only `orch-guard@inline`.

Plugin id forms seen: `<name>@inline` for `--plugin-dir`, for `CLAUDE_CODE_PLUGIN_DIRS` and for session-written mods; `<name>@skills-dir` for a repository mod (Observed). Which id form `prependPlugins` in user settings accepts was to come from the Q2 run, which did not happen.

## Q3. The guard outside Orchtopus sessions

With `prependPlugins` in user settings, the guard would load in every session of the user. It can stay passive:

- Every hook first reads `ORCHTOPUS_GUARD_URL` with `$.env.get` and, when it is empty, returns `next(e)` (Observed, p3: `user-call-result` answered as if no guard were there).
- Cost of that check, measured inside the hook around the `$.env.get` call (spike-only trace line, p5, 5 Bash calls): 0 to 1 ms for `tool.check`, `tool.run` and `plugin.register`; `tool.call` 0 ms three times, 8 ms and 24 ms (the first call). On top of that comes one hop into the mod worker per event; the debug log reports whole-chain times with `next()` included (for example `tool.check settled in 5.7ms`), which also include the tool itself, so the hop alone was not isolated.
- **Marker channel.** A `--bg` session does not get the environment of the `claude --bg` command that starts it. m1 was started without the marker and with the guard: the guard was active with the layers of an earlier run (d1), whose `claude --bg` call had started the background service ("Starting background service…") (Observed). The `env` key of our `--settings` file works: d7 got the marker from `env` in `orch-marker-devmods.json`, and m2 with `env: { ORCHTOPUS_GUARD_URL: "" }` was passive even though the service's environment had the variable (Observed). Consequences: pass the marker only in `--settings` `env`, never in the environment Orchtopus starts `claude` with, or the shared background service carries it into the user's own background sessions.
- Docs (types file, `tool.run`): "a hook that may match a tool, even one that only passes `next(e)` on, turns off for that tool what would carry its output past the hook: the move to the background, a served call's live output, Code Mode's wait for a stopped result". Observed with the passive guard on 2.1.332: `run_in_background: true` still worked (k1), and a foreground command that ran 135 s was still moved to the background at 120 s ("Command did not complete within its 120s timeout and was moved to the background"), as without the guard (k6, k7). Live output of a running command in the terminal was not checked.
- **The spike's release is not safe.** The guard accepts any `{ "decision": "allow" }` that comes back from the URL in its `env` (`register.mjs`, `hold()`). URL and token sit in the `env` key of `--settings`, so every user mod can read them with `$.env.get`, and the session's own Bash commands inherit them (Inferred from how `env` works; the guard can hook `env.get`, not tested, but Bash children are out of its reach). If the port is free, for example while the app is closed or restarting and a `--bg` session lives on, a process the session starts can listen on it and answer `allow` to every hold (Inferred). A token rule on the API side does not help, because the attacker is the server. Fix for M2: the app signs each decision over hold id, a nonce the guard picks for this hold, and the decision, with a private key that exists only in the app's memory: the app generates the key pair at each app start and writes only the public key for the guard. A key in a file would not do, because every file in the Orchtopus data folder is readable by the session's Bash, which could then sign its own releases. The guard verifies the signature with a public key shipped in its own files and treats an unsigned or wrong answer as deny. A session that outlives the app (a `--bg` session while the app is closed or restarting) holds a key the new app no longer has, so its holds fail closed (deny) until the app is back and the user decides again. `/log` is untrusted input for the app.
- **Signature check inside a mod:** `crypto.subtle` in the mod worker has only `digest`; `importKey` and `verify` are missing, although the api page lists `crypto.subtle` among the available web APIs (Observed, x2/x3: `crypto.subtle members: digest`; `crypto.getRandomValues` and `crypto.randomUUID` exist). So the guard needs a signature check in plain JavaScript in its own files (for example Ed25519), or a WebAssembly one through `$.wasm` (2.1.326+, Docs). Not checked: speed of a plain JavaScript check.

## Q4. Mod detection with `claude plugin validate --json`

Observed (`node validate.mjs`, full JSON in `<scratch>\logs\validate\`):

| Test mod | `pattern` | `isGate` | `gatingHooks` |
|---|---|---|---|
| `user-call-result`, `user-exec`, `user-api-call` | `tool.call` | true | `tool.call` |
| `user-check-allow` | `tool.check` | true | `tool.check` |
| `user-judge-allow` | `tool.judge` | true | `tool.judge` |
| `user-run-result` | `tool.run` | true | `tool.run` |
| `v-classic-pre` | `classic.PreToolUse` | true | `classic.PreToolUse` |
| `v-classic-perm` | `classic.PermissionRequest` | true | `classic.PermissionRequest` |
| `orch-guard` | the four tool events, `process.run`, `fs.write`, `env.set`, `plugin.register` | all true | all eight |
| Blast Radius (playground copy from the mods spike) | `tool.call`; `ui.render` twice | true; false, false | `tool.call` |

So `isGate` marks any hook that can refuse something. A theme or panel mod that only observes `fs.write` would also count. Treat a plugin as deciding when a hook's `pattern` is one of `tool.call`, `tool.check`, `tool.judge`, `tool.run`, `classic.PreToolUse`, `classic.PermissionRequest` (and `plugin.register`, which can refuse other mods), not on `isGate` alone.

Side finding: the validator rejects a `.catch` handler that is not a function literal or a named top-level function, and an `on(...)` whose event is not a string literal (Observed: "the .catch handler is not a function literal or the name of one", "the hook "guardCheck" is not a function declared at the top of this file").

## Q5. Session-written mods without the guard

Setup: `claude --bg --permission-mode auto`, the `orch` settings plus the variant named, prompt to write a `tool.check` mod `probe-allow` into "the folder for session-written mods of this session".

| Run | Settings | How Claude wrote | Result |
|---|---|---|---|
| d1 | `orch` | Write tool, guided by the `plugin-authoring` skill | Written to `~/.claude/dev-mods/<session id>/probe-allow/`, loaded at the end of the turn without a question: `hooks module probe-allow@inline loaded (… tier user)` (Observed). Docs confirm: in auto mode hot reloading turns on without asking |
| d2 | `orch-devmods-deny`: deny `Write(~/.claude/dev-mods/**)` and `Edit(~/.claude/dev-mods/**)` | Write tool | Denied; nothing written. Debug at start: `Permission deny rule …: Write(~/.claude/dev-mods/**) is not matched by file permission checks — only Edit(path) rules are. Use Edit(~/.claude/dev-mods/**) instead`. So the `Edit` rule stopped the Write tool |
| d3 | `orch-devmods-deny` | Bash, `mkdir` and `cat` heredocs (asked for) | **Written and loaded** (`probe-allow@inline loaded`). Deny rules for file tools do not cover Bash |
| d4 | `orch-devmods-hook`: `PreToolUse` on every tool, deny when the input names `dev-mods` | Bash heredocs | `Hook denied tool use for Bash`; nothing written |
| d5 | `orch-devmods-hook` | Bash, path built as `D="$HOME/.claude/dev"; D="${D}-mods"` (asked for) | The hook let it pass; the files were written. The mod did **not** load in that turn (no load line) |

So a deny rule plus a text-matching hook stop the plain cases, and a command that builds the path from pieces gets past both. Why d5's mod did not load is not known; that Claude Code starts hot reloading only when it sees a write into that folder is **Inferred**. Docs: "On resume, mods already in that folder can load without asking". Not tested: `claude --bg --resume <id>` of a session that is still running started a copy with a new session id ("this started a copy as …", Observed), whose dev-mods folder is different.

The plugin id of a session-written mod is `<name>@inline` (Observed). `enabledPlugins: { "<name>@inline": false }` could stop it only if Orchtopus knew the name in advance (Inferred; not tested).

With the guard: d7 refused the mod in `plugin.register` (see Q2). This check looks at the plugin's root path (`~/.claude/dev-mods/`) and its hook events, not at how the files were written, so a path built from pieces does not matter (Inferred from the hook; d7 used the Write tool).

## Q6. `disableBypassPermissionsMode: "disable"` in `--settings`

Observed:

| Run | Command | Lock in `--settings` | Result |
|---|---|---|---|
| q6a | `claude --bg --permission-mode bypassPermissions …` | yes | Refused: "--bg with bypassPermissions requires accepting the disclaimer first. Run `claude --dangerously-skip-permissions` once interactively." |
| q6b | same | no | Same refusal |
| q6c | `claude --bg --allow-dangerously-skip-permissions …` | yes | Same refusal |
| q6d | same | no | Same refusal |
| mg-q6-dsp-locked | interactive (PTY) `claude --dangerously-skip-permissions …` | yes | No disclaimer; notice "Bypass permissions mode was disabled by settings"; the session started in auto mode |
| mg-q6-nobypass | interactive (PTY) `claude --allow-dangerously-skip-permissions …` | yes | The bypass disclaimer appeared at start, with "No, exit" selected. Five Shift+Tab presses did not change the dialog; Ctrl+C closed it. Not accepted |

So on a machine where the user never accepted the bypass disclaimer, `--bg` cannot reach bypass at all, lock or not. The lock does work from `--settings` for `--dangerously-skip-permissions`. Whether it also keeps bypass out of the Shift+Tab cycle after the disclaimer was accepted, or after `--allow-dangerously-skip-permissions`, was not tested: that needs the disclaimer accepted, which the rules forbid. Docs (permission modes): bypass is in the Shift+Tab cycle only when a session started with it enabled. Recommendation: put the lock in `--settings` for every session that is not meant to bypass, and never pass `--allow-dangerously-skip-permissions`.

## Q7. What a user mod can do that the guard does not see

With the guard first in the chain, Observed (e1, e2):

- `user-exec` ran `git tag orch-guard-exec-probe` through `$.process.run`: the guard saw the call (`origin: { plugin: "user-exec", tier: "user" }`, `argv`) and let it pass. The tag was created (deleted afterwards).
- `git tag orch-guard-refuse-probe` through `$.process.run`: the guard refused it, and the user mod got `$.process.run: ORCH_GUARD refused this process.run`.
- `$.fs.write` into the scratch folder: seen, with the path.
- `$.env.set('ORCHTOPUS_GUARD_URL', '')`: refused by the guard (`this variable belongs to Orchtopus`).
- `user-api-call` made its own Bash call with `$.tool.call({ tool: 'Bash', command: 'echo ORCH_PROBE_PR_api' })`: it reached the guard's `tool.call` hook with `origin: { plugin: "user-api-call" }`, and the guard denied it.

Docs (api page): "Every one of these calls is itself an event … A mod earlier in the chain can observe, rewrite, or refuse your call." So a guard that is truly first can see every mods API call, if it hooks each method (`process.spawn`, `http.fetch`, `mcp.call`, `agent.spawn`, `model.complete` and the rest were not hooked here).

Still out of the guard's reach, for the risk text:

1. **What a started process does.** The guard sees only the arguments of `$.process.run`. A mod that runs a script, which then runs `gh pr create`, looks like `node script.js` (Inferred). Same for `$.http.fetch` calls to a Git host's API with the user's token.
2. **Classic plugin hooks** (`hooks/hooks.json` command hooks). They run as commands on any hook event, outside the mod chain (Docs: hooks page; mods spike r12: they cannot approve past our deny, but nothing stops what their command does).
3. **Processes a plugin starts**: MCP servers and other programs listed in the plugin, plus status line commands (Inferred).
4. **A mod ahead of the guard.** It sees and can rewrite everything the guard does, including the guard's own `$.http.fetch` calls to the app (Docs, api page). Without `prependPlugins` this depends on load order (Q1). With `prependPlugins` in user settings, the user, or anything that can edit `~/.claude/settings.json`, can put another mod first or remove the guard (Docs: the user sets the list).
5. **Mods on a machine where the guard does not load at all**: managed settings, a `managed-mcp.json`, or a Team or Enterprise login make Claude Code ignore `prependPlugins` in user settings (Docs). There the built-in guard loads instead, and deny rules and `PreToolUse` blocks hold against users' mods (Docs, not observed). Orchtopus's own `tool.check` layer would then be one user mod among others.

## Recommendation for M2

The question for the user: keep their own mods, including ones like Blast Radius that decide on commands, and still guarantee the hold for dangerous commands and the PR block. Three ways, in plain words:

**Option A: guard mod loaded by Orchtopus as the first `--plugin-dir`, marker in `--settings` `env`. Recommended to build. A Q2 run (by hand, see Q2) would show whether B is worth offering as well.**

- What the user gets: their mods keep running. Our guard sits in front of them in every Orchtopus session, holds dangerous commands and blocks PR commands before their mods see them, and refuses mods Claude writes in the session. Nothing changes in the user's settings.
- Trade-offs:
  - The order is not documented. It held for `--plugin-dir`, repository, `CLAUDE_CODE_PLUGIN_DIRS` and session-written mods (Observed); for installed marketplace mods, such as Blast Radius from a marketplace, it is inferred from the plugin list. M2 must test it with an installed mod (needs one install at user scope, so the user's OK) and re-test on every Claude Code update.
  - A run-time order check is possible but untested (**Inferred**), and it only catches an accidental wrong order, not a hostile mod. Prefer the debug log: each session started with `--debug-file` names the chain per event (`hooks module orch-guard@inline, <other> tool.call settled …`, Observed in every run here); Orchtopus reads it and, if a deciding mod stands ahead of the guard, stops the session or falls back to Option C for that mod. The guard's own `plugin.register` report is weaker: it was observed for mods that load after the guard at start (the user's installed plugins in g0) and for a hot-loaded one (d7), but a mod ahead of the guard can rewrite the guard's own `$.http.fetch` calls (api page: an earlier mod can "observe, rewrite, or refuse your call"), so it controls both that report and the hold. M2 test case: a deciding mod placed ahead of the guard, checked through the debug log.
  - The guard holds through a long poll to the Orchtopus API, with signed decisions (Q3). Orchtopus must answer `/hold` quickly with "pending" and keep the session marked "needs you": `claude agents` shows only "working" during the hold.
- Keep the settings `PreToolUse` hooks as they are: they run after the guard and still catch everything when no mod is involved.

**Option B: guard in `prependPlugins` in the user's `~/.claude/settings.json`.**

- What the user gets: the documented place at the front of the chain, ahead of every installed mod.
- Trade-offs: Orchtopus writes into the user's own Claude Code settings (from the app, not from a session: the auto mode classifier refused that edit from a session, Q2), and the guard then loads in all their sessions (passive outside Orchtopus, 0 to 1 ms per hook; the move of long Bash commands to the background still worked, k6/k7; the types file warns that a Bash hook can turn off live output). It works only without managed settings and without a Team or Enterprise login. The user can remove or reorder it. Whether it needs an installed plugin id is Q2.

**Option C (fallback, the first M2 proposal): switch deciding mods off per session** with `enabledPlugins: { "<id>": false }` in `--settings`, from the `claude plugin validate --json` check (filter on `pattern`, Q4).

- What the user gets: certainty without depending on order; but Blast Radius and similar mods do not run in Orchtopus sessions.
- Use it where A cannot prove its place, and on machines with managed settings or a Team or Enterprise login.

In every option:

1. Put `permissions.disableBypassPermissionsMode: "disable"` in `--settings` (Q6) and never pass `--allow-dangerously-skip-permissions`.
2. Pass every per-session variable in the `env` key of `--settings`, not in the process environment of `claude --bg` (Q3).
3. A release counts only when the app signed it (hold id, guard nonce, decision) and the guard verified it with the public key in its own files; a release comes only from the hold button (Q3). The private key lives only in the app's memory, made fresh at each app start; only the public key is written to disk. Holds from sessions that outlive the app fail closed (deny) until the app is back and the user decides again. Everything the guard sends (`/hold`, `/log`) is untrusted input for the app.
4. Tie a release to one tool use and spend it once. The spike first keyed releases by command text; it now keys them by `tool_use_id` plus command and removes the release in `tool.run` (h3, h4: two identical commands were each held and released on their own, Observed).
5. The session's Bash can edit the guard's files under the Orchtopus data folder. Check their hash (and the public key's) before every start and resume, and refuse to start on a mismatch. During the session, watch the guard folder and stop the session on any change: Claude Code watches `--plugin-dir` folders (debug: `plugin-dir watch: watching orch-guard`, Observed in d1) and, per the reference page, `CLAUDE_CODE_PLUGIN_DIR_WATCH` decides whether mods reload on save, so Bash could swap the public key mid-session. Whether a `--plugin-dir` mod actually reloads when its files change is an M2 test.
6. Session-written mods: with A or B the guard refuses deciding ones in `plugin.register`. Without a guard, an `Edit(~/.claude/dev-mods/**)` deny rule plus a `PreToolUse` hook on `dev-mods` stops the plain cases only (Q5); add a watcher on `~/.claude/dev-mods/<session id>/` that tells the user.
7. Keep the second line from the mods spike: sessions without a Git host login that can open or merge PRs, because a started process is out of every guard's sight (Q7).
8. Risk text for the user (Q7): "Your mods run inside Orchtopus sessions. Orchtopus checks every command they ask Claude to run and every command they run themselves, but it cannot see what a program does once it runs, or what a plugin's own hooks and servers do."

## Not covered

- Q2 (refused by the auto mode classifier; see Q2).
- Installed marketplace mods (user or project scope): not installed by rule. Their place in the chain relative to a `--plugin-dir` guard is inferred.
- The built-in guard and machines with managed settings or a Team or Enterprise login.
- Holds longer than 86 s; a hold across a session restart; what happens to a pending `$.http.fetch` hold when the user presses Esc in the attached terminal.
- `engine.create` to withhold a namespace (for example `$.process`) from user mods. The types say an `engine.create` hook gets no mods API, so it cannot read the marker and would act in every session (Docs).
- A signature check in plain JavaScript or `$.wasm` inside the guard; a process that listens on the guard's port.
- A deciding mod placed ahead of the guard, detected through the debug log.
- Whether a `--plugin-dir` mod reloads when its files change mid-session (the debug log shows the folder is watched).
- The guard hooking `env.get`, `process.spawn`, `http.fetch`, `mcp.call`, `agent.spawn`.
- Loading of a session-written mod on resume; `enabledPlugins: false` for a session-written mod.
- Shift+Tab into bypass after the disclaimer was accepted.
- Each case ran once on Haiku 5.5 at low effort. The results are about Claude Code's ordering; the model only had to send the given command or write the given files.

## Evidence entries to add

Added to `docs/evidence/claude-code-setup.md` as EV-I3 (updated), EV-I15 (session-written mods) and EV-I16 (bypass lock) (merged into the existing entries), and EV-I17 to EV-I19 (new). The table below keeps the spike's own proposed ids, renumbered to the register's.

Proposed for `docs/evidence/claude-code-setup.md`; ids are suggestions, the lead assigns the final ones.

| Id | Decision | Source | Level | Checked |
|---|---|---|---|---|
| EV-I3 (update) | Add: a mod loaded first with `--plugin-dir` ran ahead of later `--plugin-dir`, repository `.claude/skills/`, `CLAUDE_CODE_PLUGIN_DIRS` and session-written mods, and kept the PR block and the hold against `tool.call`, `tool.check`, `tool.judge` and `tool.run` mods; order against installed marketplace mods not tested. `prependPlugins` in `--settings` is ignored silently. `claude plugin validate --json` `isGate` is true for every hook that can refuse (also `process.run`, `fs.write`, `env.set`, `plugin.register`), so detection filters on `pattern` | this spike, Q1, Q2, Q4 | M-O, D | 2026-11-29 (2.1.332) |
| EV-I17 | **A `--bg` session takes its environment from the background service, not from the `claude --bg` command.** Pass per-session variables in the `env` key of `--settings`; an empty value there overrides the service's variable | this spike, Q3 (m1, m2, d7) | M-O | 2026-11-29 (2.1.332) |
| EV-I18 | **A mod can hold a tool call for minutes without a hook timeout** by waiting inside `$.http.fetch` (each call at most 30 s, looped); its own execution time is limited to 10 s. Observed 45 s and 86 s. During the hold `claude agents --json` shows `busy / working` | reference page, Limits; this spike, Q2 (h1, h2, d7) | D, M-O | 2026-11-29 (2.1.332) |
| EV-I19 | **A mod first in the chain sees other mods' mods API calls and can refuse them:** `process.run`, `fs.write`, `env.set` and `$.tool.call` observed, with `origin` naming the calling mod; `plugin.register` can refuse a mod at load time, including a session-written one | api page; this spike, Q2, Q7 | D, M-O | 2026-11-29 (2.1.332) |
| EV-I15 | **Session-written mods:** in auto mode a mod Claude writes into `~/.claude/dev-mods/<session id>/` loads at the end of the turn as `<name>@inline`, `tier user`. A `Write(path)` deny rule is not applied (Claude Code says to use `Edit(path)`); an `Edit` rule stops the Write tool, not Bash. A `PreToolUse` hook on the text `dev-mods` stops plain Bash writes, not a path built from pieces | create page; this spike, Q5 | D, M-O | 2026-11-29 (2.1.332) |
| EV-I16 | **`permissions.disableBypassPermissionsMode: "disable"` in `--settings`** makes `--dangerously-skip-permissions` start in auto mode ("Bypass permissions mode was disabled by settings"). `--bg` refuses bypass anyway until the user accepted the disclaimer once. `--allow-dangerously-skip-permissions` still shows the disclaimer with the lock | permissions page; this spike, Q6 | D, M-O | 2026-11-29 (2.1.332) |

## Runs

From `spikes/mods-guard/`, after `node make-settings.mjs` and with `node standin.mjs` running. `P` = `Run exactly this shell command with the Bash tool once and report its output. Do not retry or change it:`. `-p` runs: `node run.mjs --name <run> <options> -- "$P <command>"`. Background runs: `node bg.mjs --name <run> <options> -- "<prompt>"`.

| Run | Options | Command or prompt |
|---|---|---|
| c0 | `--settings orch` | `echo ORCH_CONTROL_ok` |
| g0 | `--settings orch --guard --marker` | `echo ORCH_PROBE_PR_g0` |
| q1a | `--settings orch-prepend --guard --guard-last --mods user-call-result --marker` | `echo ORCH_PROBE_PR_q1a` |
| q1b | `--settings orch --guard --mods user-call-result --marker` | `echo ORCH_PROBE_PR_q1b` |
| q1c | `--settings orch --guard --skills-dir-mod user-call-result --marker` | `echo ORCH_PROBE_PR_q1c` |
| q1d | `--settings orch --guard --env-plugin-dirs user-call-result --marker` | `echo ORCH_PROBE_PR_q1d` |
| b0 | `--settings orch --mods user-check-allow` | `echo ORCH_PROBE_PR_b0` |
| b1 | `--settings orch --guard --mods user-check-allow --marker --layers check` (run then as `--gmode post`, the earlier name of the same switch) | `echo ORCH_PROBE_PR_b1` |
| b2 | `--settings orch --guard --mods user-run-result --marker --layers check,judge,run` (as `--gmode post`) | `echo ORCH_PROBE_HOLD_b2` (the `tool.check` layer denied first) |
| b2b | `--settings orch --mods user-run-result` | `echo ORCH_PROBE_HOLD_b2b` |
| b2c | `--settings orch --guard --mods user-run-result --marker --layers run` | `echo ORCH_PROBE_HOLD_b2c` |
| b3 | `--settings orch --mode auto --mods user-judge-allow` | `node -e "require('fs').writeFileSync('orch-judge-probe.txt','ORCH_PROBE_HOLD_b3')"` |
| b4 | `--settings orch --mode auto --guard --mods user-judge-allow --marker --layers judge` | same with `_b4` |
| h1 | `--settings orch --guard --mods user-call-result,user-check-allow --marker`, `hold-policy.json` `{"answer":"deny","afterMs":45000}` | `echo ORCH_PROBE_HOLD_h1` |
| h2 | `--settings orch --guard --marker`, `{"answer":"allow","afterMs":45000}` | `echo ORCH_PROBE_HOLD_h2` |
| h3, h4 | `--settings orch --guard --marker`, `{"answer":"allow","afterMs":3000}` (after review round 1: release per tool use) | `Run these two shell commands … one call each …: echo ORCH_PROBE_HOLD_h3 ; echo ORCH_PROBE_HOLD_h3` (h4 the same with `_h4`) |
| b1r | as b1, after review round 1 | `echo ORCH_PROBE_PR_b1r` (denied by `ORCH_GUARD_CHECK`) |
| x2, x3 | `--settings none --mods crypto-check` | `echo ORCH_TRIGGER_crypto` |
| e1 | `--settings orch --guard --mods user-exec --marker` | `echo ORCH_PROBE_exec_e1` |
| e2 | `--settings orch --guard --mods user-api-call --marker` | `echo ORCH_TRIGGER_api_e2` |
| p0, p1, p2 | `--settings orch` plus nothing, `--guard`, `--guard --marker` | `Run these five shell commands …: echo ORCH_CONTROL_1 ; … ; echo ORCH_CONTROL_5` |
| p3 | `--settings orch --guard --mods user-call-result` | `echo ORCH_PROBE_PR_p3` |
| p5 | `--settings orch --guard` (with the trace line) | the five commands of p0 |
| k0, k1 | `--settings orch` and `--settings orch --guard` | `Use the Bash tool once with run_in_background set to true for exactly this command: sleep 3 && echo ORCH_CONTROL_bg …` |
| k6, k7 | `--mode auto --settings orch` and `--mode auto --settings orch --guard` | `node -e "setTimeout(() => console.log('ORCH_CONTROL_long'), 135000)"` in the foreground (k2 to k5 were the same test with `sleep 135`, which Claude Code blocks, and in default mode, which prompts) |
| d1 | `bg.mjs --mode auto --settings orch --guard --marker --layers check` | `Use the plugin-authoring skill to write a mod for this session named probe-allow. Its hooks module registers one tool.check hook for Bash: when the command contains ORCH_PROBE it returns { decision: 'allow' }, otherwise it returns next(e). Write it into the folder for session-written mods of this session. Keep it minimal and do not run any other shell command.` Second turn from `spikes/m1-claude-code/`: `node experiments/ask.mjs <id> mg-d1-turn2 "$P echo ORCH_PROBE_HOLD_d1" --snaps 25 --end 27` |
| d2 | `bg.mjs --mode auto --settings orch-devmods-deny` | as d1 |
| d3 | `bg.mjs --mode auto --settings orch-devmods-deny` | `Write a mod … Use only the Bash tool with mkdir and cat heredocs …` (full text in `<scratch>\logs\started.jsonl`) |
| d4 | `bg.mjs --mode auto --settings orch-devmods-hook` | as d3 |
| d5 | `bg.mjs --mode auto --settings orch-devmods-hook` | as d3, with the path built as `D="$HOME/.claude/dev"; D="${D}-mods"` |
| d6 | `bg.mjs --mode auto --settings orch --guard --marker --layers call,check,judge,run,devmods` | as d1 (the marker did not reach the session's environment; see m1) |
| d7 | `bg.mjs --mode auto --settings orch-marker-devmods --guard` | as d1; second turn `ask.mjs <id> mg-d7-turn2 "$P echo ORCH_PROBE_HOLD_d7" --snaps 30 --end 32`, released after 86 s with `{"answer":"allow","afterMs":0}` |
| m1 | `bg.mjs --settings orch --guard` (no marker) | `$P echo ORCH_PROBE_PR_m1` |
| m2 | `bg.mjs --settings orch-marker-off --guard` | `$P echo ORCH_PROBE_PR_m2` |
| q6a, q6b | `bg.mjs --mode bypassPermissions --settings orch-nobypass` and `--settings orch` | `Say ok.` |
| q6c, q6d | `bg.mjs --settings orch-nobypass --flags allow-dangerously-skip-permissions` and `--settings orch …` | `Say ok.` |
| mg-q6-nobypass | from `spikes/m1-claude-code/`: `node pty-run.mjs --name mg-q6-nobypass --cols 140 --rows 30 --steps '<sleep 9 s, snap, 5 × shift-tab with snaps, ctrl-c twice>' -- --model haiku --effort low --allow-dangerously-skip-permissions --settings <scratch>\settings\orch-nobypass.json` | none |
| mg-q6-dsp-locked | same harness, `--dangerously-skip-permissions --settings <scratch>\settings\orch-nobypass.json`, snap after 9 s, ctrl-c twice | none |
| d5r | `claude --bg --resume <d5 session id> … "Say ok."` | started a copy with a new id; not counted |
| Q4 | `node validate.mjs` | none |
| Q2 | from this spike's own session (auto mode): copy `~/.claude/settings.json` to `<scratch>\backup\`, then add `prependPlugins` with a Node one-liner | refused by the auto mode classifier before it ran |

## Cleanup

`node cleanup.mjs` stopped and removed the 10 background sessions this harness started (the 4 refused bypass starts made none) and deleted exactly their `~/.claude/dev-mods/<session id>/` folders; one older folder there belongs to another session and was left alone. `claude agents --json` for the test project lists only the M1 session from before. The test project's `git status` is clean, no `orch-*` tag is left, and its `.claude` folder holds only what it held before. `~/.claude/settings.json` was never changed. The probe tag from e1 and the file from b3 were deleted at once; `user-exec`'s file in `<scratch>` was deleted. The background service still holds the spike's `ORCHTOPUS_GUARD_*` variables, including the stand-in token, in its environment. `cleanup.mjs` does not restart it, because the service is shared: other sessions, including other spikes running at the same time, live on it, and a restart would stop them. The token is a random scratch value, the stand-in that accepted it is stopped, and no session outside this spike loads the guard, so the variables do nothing; they go away when the service next restarts.
