# M2 contract run: real Claude Code CLI

Record of Task 23 of `docs/plans/2026-11-30-m2-needs-you.md`. One row per step; every cell stays empty until the step has been run.

- Plan: `docs/plans/2026-11-30-m2-needs-you.md`, Task 23. Open tests behind it: `docs/spikes/2026-11-30-m2-open-tests.md`. Classifier recipe for step 10: `docs/spikes/2026-11-29-classifier-blocks.md`.
- Setup: `npm run build && npm run start` with a scratch `ORCHTOPUS_DATA_DIR`; a scratch `acme-app` with a local bare remote (`setup.mjs --reset`); session `upload-fix`; model haiku, effort low; Claude Code 2.1.332 or later. The user's login and usage are used, so the user is present.
- Columns: **Result** is `pass`, `fail` or `not reached`, with the measured value where the step names one. **Date** is `YYYY-MM-DD`. **CLI version** is the output of `claude --version` at the time. **Evidence** names a file, log line, screenshot or measurement; it contains no private path and no real name (demo names only).
- Marks as in the open-tests record: **Observed** (seen in a log, a settings hook log or on screen), **Docs**, **Inferred**.
- User steps are marked **(user)**: the user does or approves the action.

## Steps

| Step | What | Result | Date | CLI version | Evidence |
|---|---|---|---|---|---|
| 1 | Prepare: `claude --version` is 2.1.332 or later; build and start; add `acme-app`; start session `upload-fix` | | | | |
| 2 | Cold card time (Done-when 1): after 5 minutes idle, `npm test` three times in manual mode; seconds from the helper's `hook.received` to `case.opened` and to the card on screen; pass is at most 2 s each | | | | |
| 3 | Permission: Allow once runs the command; Always allow in this project adds `rule.added` and the next same-family call asks nothing, settings files unchanged (K3, interactive); Deny with a note shows the note to Claude; Deny and stop ends the turn | | | | |
| 4 | Question: an `AskUserQuestion` card answers the session; then answer once in the terminal first (K5) | | | | |
| 5 | App closed, permission: with the app closed the terminal prompt works; after reopening, the card left for the full 600 s says "Answer in the terminal" and the terminal prompt works | | | | |
| 6 | Danger: `git push --force` to the scratch remote shows command, cwd and blast radius; Enter and Space do nothing; the 1 s hold allows once; the same command again asks again | | | | |
| 7 | Terminal answer first: Yes in the terminal closes the open card ("Allowed in the terminal"); a later click on Deny shows "Already answered in the terminal", no duplicate delivery | | | | |
| 8 | Danger, app restarted: close the app during a hold and reopen within 2 minutes; the asker rejoins and the card shows the full command | | | | |
| 9 | Danger, parked: app closed during a hold and left closed past 570 s; the call is denied with the park reason; on the next start the card is parked with redacted text and the sentence about memory; a hold shows "Waiting to deliver" until the session is idle, then sends the PTY message and the retry passes. Also Esc in the terminal during a hold: `status` goes `idle` with no `Stop` and the card shows parked (K11, spec 2.8) | | | | |
| 10 | Auto mode: block provoked with the classifier recipe, card after `Stop`, Allow once sends a message naming the command and the risk. Extra: a `PreToolUse` stand-in answering `allow` for that command, then retry; does the classifier still block (if not, backlog item "one-time release for auto-blocks"). Auto-paused: try for 15 minutes, otherwise record "not reached" | | | | |
| 11 | Stalled: default times, a Bash call with the default 120 s limit that sleeps 15 minutes; the card "Stalled" appears about 12 minutes in and closes on the next event | | | | |
| 12 | Guard: debug log chain line lists `orchtopus-guard@inline` first; the guard's `tool_use_id` equals the `PreToolUse` one (K9); `checkChain` on the real log, trimmed copy committed as `src/main/base-setup/fixtures/debug-chain-ok.log`; the Read tool and `cat` on `<state>\secret\hook-<id>` are refused or held. **(user)** OK for a session-written deciding mod in `~/.claude/dev-mods/` (auto mode): refused in `plugin.register`; folder deleted afterwards (K6, `enabledPlugins`) | | | | |
| 13 | T1 again. **(user)** approve `claude plugin marketplace add` and `install t1-allow-all@t1-local --scope user`; a dangerous call is still held; record the chip state ("2 mods off" or none). **(user)** approve the uninstall; `claude plugin list` is back to the start | | | | |
| 14 | Docs-only claims: project `settings.local.json` with `disableAllHooks: true`; cards still appear (K4 through the app, interactive and `--bg`) | | | | |
| 15 | Notifications. **(user)** window in the background, a new case shows a toast titled by kind with the body "A session needs you. Open Orchtopus."; no project name or command; a click opens the card. **(user)** Do Not Disturb on, open a case: no banner, the card exists (EV-N5). Also from the Task 15 UI review: a click in Notification Center, a cold start from a toast, show-then-close flash with Do Not Disturb off, `powerMonitor` lock events | | | | |
| 16 | Cold-start budget: five runs each of the shipped `orchtopus-hook.cmd check` with a Bash and a PowerShell fixture; medians against spec 3.7 | | | | |
| 17 | T3. **(user)** accept the bypass disclaimer once with `claude --dangerously-skip-permissions` in a scratch folder. `--bg` with the lock and each bypass flag, and a control without it; mode read from `agents --json` and a hook's `permission_mode`. **(user)** remove the accepted-disclaimer key afterwards. If the lock fails for `--bg`, write the follow-up (refuse starts whose user settings allow bypass) into the lead's open decisions | | | | |
| 18 | Power resume. **(user)** sleep for 2 minutes with a busy session; no stalled case after resume (spec 4.4, EV-H20) | | | | |

Steps 19 to 21 (evidence entries, `docs/progress.md`, `npm run check` and the commit) are bookkeeping and have no row.

## Extra checks reserved for this run

These come from the M2 hand-over notes, not from the plan's 21 steps.

| Check | What | Result | Date | CLI version | Evidence |
|---|---|---|---|---|---|
| X1 | Hook helper p95 under 400 ms on a quiet machine with the detector built in (PR 42): ten or more runs of the shipped helper in `check` mode, Bash and PowerShell fixtures; report p50 and p95 (`npm run bench:hook` of Task 21 runs five per case, so use at least ten runs for a p95) | | | | |
| X2 | Multi-select answer joining (PR 40): a real multi-select `AskUserQuestion` answered from a card; the answers reach Claude joined with `", "` exactly as the real CLI expects (compare `PostToolUse` `tool_input.answers` with the fixture `PostToolUse.ask-user-question`) | | | | |
| X3 | Toast click during startup (PR 46): quit the app, trigger a toast, click it while the app is still starting; the app opens on the right card (cold start from a toast and a click while the window is not yet created) | | | | |
