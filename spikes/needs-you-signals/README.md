# Spike harness: "needs you" signals in background sessions

Small Node 24 scripts that start `claude --bg` sessions, keep one app-owned `claude attach` PTY each, and log every signal Orchtopus could use for the M2 inbox and stalled detection on one millisecond clock. Findings: `docs/spikes/2026-11-29-needs-you-signals.md`.

Everything a run writes lives in `%TEMP%\orchtopus-spike-signals\` (override with `ORCH_SIGNALS_ROOT`), never in this repo:

| Path | Contents |
|---|---|
| `acme-app\` | Test project: git repo with one commit |
| `config\settings\base.json`, `refresh.json` | Settings for `--settings` (from `setup.mjs`) |
| `config\policy.json` | What a hook or the receiver does right now, per event and optionally per session |
| `logs\hooks.jsonl` | Every command hook input (`t` = wall clock in ms when the hook process started) |
| `logs\http.jsonl` | `PermissionRequest` http hook requests, answers and `client-closed` / `socket-closed` |
| `logs\statusline.jsonl` | Every status line run |
| `logs\agents.jsonl` | Every change of a background session in `claude agents --json --all --cwd <acme-app>`, with the poll's start `t0` and end `t1` |
| `logs\polls.jsonl` | Start and end of every `agents --json` call (duration under load) |
| `logs\steps.jsonl`, `results.jsonl` | What a scenario did (keys, prompts) and its per-sample results |
| `logs\screens\<run>.jsonl` | PTY screen whenever it changed (checked every 250 ms) |
| `logs\started.jsonl` | Sessions this harness started (`cleanup.mjs` removes only these) |

Hooks and the status line run inside background sessions, whose environment comes from the shared Claude Code supervisor. They get the scratch root as an argument (`--root`), not as an env variable.

Child `claude` processes get a clean environment (`CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_AGENT_SDK_*`, `CLAUDE_PREVIEW_*`, `CLAUDE_PID`, `ANTHROPIC_BASE_URL`, `ELECTRON_RUN_AS_NODE` removed). Probe sessions run `--model haiku --effort low --permission-mode manual`, with `worktree.bgIsolation: "none"`.

## Prerequisites

1. Claude Code 2.1.332 (`claude --version`); `npm ci` in the repo root (node-pty).
2. `node setup.mjs`, then `node trust.mjs` once. It accepts the workspace trust dialog for `<scratch>\acme-app` (writes `hasTrustDialogAccepted` for that path into `~/.claude.json`; `claude --bg` refuses an untrusted folder).

## Tools

| Script | Purpose |
|---|---|
| `setup.mjs [--reset]` | Test project, token, settings variants. `base`: a command hook (`hook.mjs`) on 17 events, `PermissionRequest` as http hook (timeout 600 s) plus command hook, status line. `refresh`: `base` plus `statusLine.refreshInterval: 5` |
| `receiver.mjs` | HTTP hook receiver on `127.0.0.1:47623` with a bearer token. Policy `http:<Event>[@<id>]`: `empty` (default), `hold` (never answers), `allow`, `deny`, `answer` (answers an `AskUserQuestion` with option `pick`) |
| `hook.mjs --root <dir>` | Command hook: logs the input; policy `<Event>[@<id>]` mode `stop-once` makes `Stop` exit 2 once per turn |
| `statusline.mjs --root <dir>` | Status line command; logs its input |
| `watch.mjs [--seconds 3600]` | Polls `claude agents --json` back to back (one call took 0.3 to 4.9 s in the spike, median 0.46 s) and logs changes |
| `scenarios.mjs <name> [--n 10] [--settings base]` | The spike runs, see below |
| `timeline.mjs <short id> [--no-status]` | One session's merged timeline: steps, hooks, http, status line, `agents --json` |
| `analyze.mjs` | Summary numbers from `results.jsonl` and the logs (the tables in the findings) |
| `cleanup.mjs [--dry-run]` | `claude stop` and `claude rm` for the sessions in `started.jsonl` only |

## Scenarios

Run `node receiver.mjs` and `node watch.mjs --seconds 14400` in two other terminals first. Policies are keyed by session id, so scenarios can run at the same time.

| Name | Question | What it does |
|---|---|---|
| `q1-unattached` | Q1, Q2 | Four sessions, never attached: a permission prompt, a question in text, an `AskUserQuestion` call, a plain turn. Waits 150 s |
| `q1-attached` | Q1, Q2 | One attached session: permission prompt left open 75 s then Esc, text question, `AskUserQuestion` left open 75 s then Enter |
| `q3-stop` | Q3 | N turns; time from `Stop` to `agents --json` leaving `working` |
| `q3-esc` | Q3 | N permission prompts answered with Esc; `agents --json` for 45 s after each. Superseded by `q3-esc2`: after a few rejections the model stopped calling Bash |
| `q3-esc2` | Q3 | Esc only after the `PermissionRequest` hook fired, a fresh session every 3 samples, 75 s of watching after each Esc |
| `q3-stoponce` | Q3 | N turns with a `Stop` hook that continues once; time from the second `Stop` to leaving `working` |
| `q3-start` | Q3 | N fresh unattached starts; `agents --json` states before the first hook |
| `q4` | Q4 | `PermissionRequest` held by the receiver; answered in the PTY with Enter (3), Esc (3), "No" (1) |
| `q2-answer` | Q2 | `AskUserQuestion` answered by the receiver (`answer`, option 2), attached and with the PTY detached |
| `q5` | Q5 | A 3-minute `node -e` timer in the foreground (Bash timeout 300 s), then a long text-only turn. Run once with `--settings base` and once with `--settings refresh` |
| `q5b` | Q5 | The same timer without a Bash `timeout` (moves to the background after 120 s), then one reasoning turn at `--effort high` |

Finish with `node cleanup.mjs`.
