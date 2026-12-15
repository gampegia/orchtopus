# Spike harness: side chat mechanics (M3 wave 2)

Node 24 scripts that run the real `claude` CLI against the throwaway repo `%TEMP%\orchtopus-spike-w2b\acme-web`, so they never meet the sessions of other spikes. Findings: `docs/spikes/2026-12-14-m3-w2b-sidechat.md`. Uses `../m1-claude-code/lib/common.mjs` for the clean child environment and the exe lookup.

| Script | Test | Output under `%TEMP%\orchtopus-spike-w2b\logs\` |
|---|---|---|
| `setup.mjs` | creates `acme-web` (one commit) | |
| `s1-fork-idle.mjs` | S1, S3, S7: original `-p --session-id`, fork with `--tools "" --strict-mcp-config`, resume check | `s1.json` |
| `s2-fork-midturn.mjs` | S2: fork while the original runs a 40 s `node -e` timer | `s2.json` |
| `s4-s5-followup.mjs` | S4 (resume the fork) and S5 (`--no-session-persistence`); needs `s1.json` | `s4.json`, `s5.json` |
| `s6-bg.mjs` | S6: the same against `claude --bg` | `s6.json` |
| `s1b-safe-mode.mjs` | extra: S1 fork with `--safe-mode` | `s1b.json` |
| `cleanup.mjs` | stops and removes only the `--bg` sessions listed in `started.jsonl` | |

Transcript files are only looked up by name for size and mtime, never read. The JSON logs hold session ids; redact them before quoting.
