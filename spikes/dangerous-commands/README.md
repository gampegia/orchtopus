# Spike: dangerous-command detection (M2 research)

Throwaway code for `docs/research/2026-11-29-dangerous-command-detection.md`. Not product code.

- `rules.mjs`: the proposed first list as data.
- `detect.mjs`: detector prototype (unbash for Bash, tree-sitter-powershell for PowerShell, a small cmd.exe splitter).
- `cases.mjs`, `run-tests.mjs`: positive and negative cases; `node run-tests.mjs`.
- `blast.mjs`, `bench/blast-run.mjs`: read-only blast-radius probes against a scratch repo in `%TEMP%\orchtopus-research-danger`.
- `bench/`: cold-start and parser probes.

Install with `npm install --ignore-scripts` inside this folder; `node_modules` is not committed.
