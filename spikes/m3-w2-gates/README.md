# Spike harness: M3 wave 2 gate mechanics

Small Node 24 scripts that start `claude --bg` sessions with hooks from `--settings` and log every hook input, to see how skills, gate commands, answer delivery and a `Stop` block look to hooks. Findings: `docs/spikes/2026-12-14-m3-w2-gates.md`.

Everything a run writes lives in `%TEMP%\orchtopus-spike-gates\` (override with `ORCH_GATES_ROOT`), never in this repo:

| Path                          | Contents                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `acme-app\`                   | Test project: git repo with one commit and the project skill `.claude\skills\acme-skill\SKILL.md`               |
| `config\settings\<mode>.json` | One settings file per hook mode: `log`, `gate-allow`, `gate-deny`, `stop-once`                                  |
| `logs\hooks.jsonl`            | Every hook input (`t` = wall clock in ms when the hook process started, `mode`, `out` = what the hook answered) |
| `logs\steps.jsonl`            | What a test did (start, attach, typed text, resume)                                                             |
| `logs\started.jsonl`          | Sessions this harness started, including copies `--resume` created (`cleanup.mjs` removes only these)           |
| `logs\result-<test>.json`     | A test's scrubbed result (no home path, session ids as `<session>`)                                             |
| `logs\screens\`               | PTY screen snapshots                                                                                            |

Sessions run `--model haiku --effort low --permission-mode manual`, `worktree.bgIsolation: "none"`, `permissions.allow: ["Skill"]`. node-pty resolves from the main checkout's `node_modules` (Node walks up from the worktree).

## Use

1. `node setup.mjs`
2. `node trust.mjs` once: accepts the workspace trust dialog for `acme-app` (Claude Code writes the trust entry itself).
3. `node run.mjs <test>`, tests: `t1` (skill started by Claude), `t2` (skill typed as `/acme-skill`), `t3t5a` (text question, then the answer typed into the PTY, then `/blue`), `t4a` / `t4b` (gate command allowed with context / denied with a wait reason), `t5b` (`--bg --resume` against running and stopped sessions), `t5c` (stop, then a flag-less resume), `t6` (`Stop` block once). Tests start their own sessions and can run in parallel.
4. `node cleanup.mjs` stops and removes every session in `started.jsonl`.
