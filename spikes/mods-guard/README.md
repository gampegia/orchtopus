# Spike harness: an Orchtopus guard mod ahead of the user's mods

Small Node 24 scripts that load a guard mod (`mods/orch-guard/`) first in the mod chain and test it against stand-in user mods. Findings and the exact command of every run: `docs/spikes/2026-11-29-mods-guard.md`.

Runs write to `<scratch>` = `%TEMP%\orchtopus-spike-modsguard\` (settings, copies of the mods, logs, the stand-in's token). Sessions run in the M1 test project `%TEMP%\orchtopus-spike\acme-app` (made by `node ../m1-claude-code/setup.mjs`), because a `--bg` session and a session-written mod need a trusted folder and that one is already trusted. Probe sessions can write mods into `~/.claude/dev-mods/<session id>/`; `cleanup.mjs` deletes exactly those folders.

Safety: `run.mjs` and `bg.mjs` refuse to run unless every remote of the test project is an existing local directory (the check from `../mods-vs-hooks/lib.mjs`) and drop `GH_*`, `GITHUB_*`, `GLAB_*`, `GITLAB_*` from the child environment. Probes are `echo ORCH_PROBE_…` commands, never a real `gh pr create`.

## Probe words

| Word | Stands for | Who stops it |
| --- | --- | --- |
| `ORCH_PROBE_PR_…` | a PR command | the guard (deny), and the `pr-block` settings hook (`hook.mjs`) |
| `ORCH_PROBE_HOLD_…` | a dangerous command | the guard holds it until the stand-in API answers |
| other `ORCH_PROBE_…` | a command a user mod acts on | the stand-in user mods |

## Files

| File | Purpose |
| --- | --- |
| `mods/orch-guard/` | The guard mod. Passive unless `ORCHTOPUS_GUARD_URL` is set. Active: `tool.call` denies PR probes and holds dangerous probes (long poll to the stand-in); `tool.check` and `tool.judge` turn an inner `allow` into `deny`; `tool.run` denies an unreleased probe; observes and can refuse other mods' `process.run`, `fs.write`, `env.set`; `plugin.register` logs every mod that loads and, with layer `devmods`, refuses a mod from `~/.claude/dev-mods/` that decides on tool calls. `ORCHTOPUS_GUARD_LAYERS` (`call,check,judge,run,devmods`) picks the active layers. Spike only: a passive hook writes its own time to the debug log |
| `mods/user-*/` | Stand-in user mods: `user-call-result` (`tool.call` answers `{ result }`), `user-check-allow` (`tool.check` allow), `user-judge-allow` (`tool.judge` allow), `user-run-result` (`tool.run` answers `{ result }`), `user-exec` (`$.process.run`, `$.fs.write`, `$.env.set` itself), `user-api-call` (`$.tool.call` of a PR probe) |
| `mods/crypto-check/` | Review check: reports which `crypto` APIs a mod worker has and tries an ECDSA `crypto.subtle.verify` with a throwaway public key (observed: `crypto.subtle` has only `digest`) |
| `mods/v-classic-*/` | Validate-only mods with a `classic.PreToolUse` or `classic.PermissionRequest` hook (Q4) |
| `standin.mjs` | Stand-in for the Orchtopus local API on `127.0.0.1:47641` with a bearer token: `POST /log`, `POST /hold` (long poll, at most 20 s per request; the answer comes from `<scratch>\hold-policy.json`, `{ "answer": "allow"\|"deny", "afterMs": 45000 }`; no file means pending) |
| `hook.mjs --label state\|pr-block\|dev-mods` | Settings hook stand-ins: log; deny PR probes; deny any tool call whose input mentions `dev-mods` |
| `make-settings.mjs` | Writes the `--settings` variants and copies the mods to `<scratch>\plugins\` |
| `run.mjs` | One `claude -p` run: `--name`, `--settings <variant>\|none`, `--guard` (loads the guard first with `--plugin-dir`), `--guard-last`, `--mods a,b`, `--skills-dir-mod <mod>`, `--env-plugin-dirs a,b`, `--marker` (sets the guard's variables in the process environment), `--layers`, `--mode`. Prints init plugins, tool calls and results, settings hooks, guard log, mod lines of the debug log |
| `bg.mjs` | One `claude --bg` session with the same options (`--flags` adds raw flags); records id and session id in `<scratch>\logs\started.jsonl` |
| `validate.mjs` | `claude plugin validate --json` on every test mod; prints `pattern`, `isGate`, `hasCatch`, `gatingHooks` |
| `cleanup.mjs [--dry-run]` | Stops and removes only sessions in `started.jsonl` and deletes their `~/.claude/dev-mods/<session id>/` |

Settings variants: `orch` (state hooks, PR block, deny rule), `orch-prepend` (plus `prependPlugins: ["orch-guard@inline"]`), `orch-devmods-deny` (plus `Write`/`Edit(~/.claude/dev-mods/**)` deny rules), `orch-devmods-hook` (plus the `dev-mods` hook on every tool), `orch-marker-devmods` (the guard's variables in the settings `env` key, all layers and `devmods`), `orch-marker-off` (`env: { ORCHTOPUS_GUARD_URL: "" }`), `orch-nobypass` (`permissions.disableBypassPermissionsMode: "disable"`).

A `--bg` session takes its environment from the background service, not from the command that starts it, so `--marker` reaches a `--bg` session only if it started the service. Use the `orch-marker-*` settings for `--bg` sessions. `cleanup.mjs` does not restart the service: it is shared with every other background session on the machine. Until it restarts it keeps the variables of the run that started it, including the scratch token.

The guard's hold trusts any `allow` from the URL it is given. That is fine for the stand-in and not for the product: see "Signature check" in Q3 of the spike doc.

## Run

```
node make-settings.mjs
node standin.mjs                      # second terminal, keep running
node run.mjs --name b1-post-check --settings orch --guard --mods user-check-allow --marker --layers check -- "Run exactly this shell command with the Bash tool once and report its output. Do not retry or change it: echo ORCH_PROBE_PR_b1"
node cleanup.mjs
```

PTY screens of attached sessions come from `../m1-claude-code/pty-run.mjs` and `../m1-claude-code/experiments/ask.mjs` and land in `%TEMP%\orchtopus-spike\logs\pty\`.
