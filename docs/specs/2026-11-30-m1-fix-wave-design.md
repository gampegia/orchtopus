# M1 fix wave: design

Date: 2026-11-30
Status: draft for user approval, red-team findings folded in (together with the plan `docs/plans/2026-11-30-m1-fix-wave.md`)
Scope source: `docs/progress.md` → Next → 1, plus three items found after that list (F17 to F19 below).
Not in scope: M2 design work (`docs/specs/2026-11-30-m2-prep-decisions.md`, owned by the M2 lead session) and the "M1 leftovers" list in `docs/progress.md`.

## Intent

M1 works, but a review on 2026-11-30 found defects that lose data, hang, block a session or let a session run without its hooks. This wave fixes them before M2 builds on the same code: worktree create and remove, the git and child environment, the hook launcher, `api.json`, test isolation, and the repo tooling that keeps the public repo clean (pre-push gate, tests that pin the setup rules).

Goals: every listed item fixed with a test, or moved to the backlog with a reason. `npm run check` green locally and on `windows-latest`. No CI flake fixed by a retry.

Non-goals: new features, the M2 hard-block set, the M1 leftovers list, UI polish beyond the one dialog change in F3.

Anti-goals: a fix that hides a failure (retry loops around crashes, `--force` on user data, `git worktree prune`), a fix that drops user configuration from the child environment, a pre-push gate that passes when gitleaks is missing.

## Approaches

1. **Chosen: four parallel lanes by file ownership, one PR per lane.** Git and worktrees; Claude launch and env; hooks and `api.json`; repo tooling. Lanes touch disjoint files (one shared one-line hunk, see the plan), so they run in parallel worktrees and review in parallel.
2. One PR for everything. Simpler merge, but one long review and no parallel work. Rejected: the plan rule asks for parallel lanes.
3. One PR per item (19 PRs). Smallest diffs, but many CI runs on a Pro plan and many merges of the same files (`worktrees.ts` alone gets five items). Rejected.

## Facts checked on 2026-11-30

Installed: Claude Code 2.1.332, npm 11.19.0, Node 24.20.0, gitleaks 8.30.1 (winget). Docs read: code.claude.com settings, hooks, env-vars, plugin marketplace reference.

- **`disableAllHooks`**: settings precedence is managed > command line (`--settings`) > local > project > user. A scalar key takes the value of the highest scope, hook arrays merge across scopes. So `"disableAllHooks": false` in our `--settings` file overrides a `true` in the user's local, project or user settings. Only managed settings can still turn our hooks off (`allowManagedHooksOnly`, or managed `disableAllHooks`); the docs do not say whether `allowManagedHooksOnly` also drops `--settings` hooks. That case is out of our control and is noted, not fixed.
- **Hook exit code 2**: for `PreToolUse` it blocks the tool call and feeds stderr to Claude. For `SessionStart` and `Notification` it does not block. For the status line the exit code is not documented. Other non-zero codes are a non-blocking error. `onFailure: "block"` (2.1.295+) acts like exit 2 when the hook itself fails to run.
- **Variables Claude Code sets in its children** (docs): `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_EFFORT`, `CLAUDE_CODE_REMOTE`, `CLAUDE_ENV_FILE`. Observed in a session started by the Claude desktop app, not documented: `CLAUDE_PID`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_HOST_*`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_SDK_*`, `CLAUDE_AGENT_SDK_*`, `CLAUDE_PREVIEW_*`, plus a set of `CLAUDE_CODE_*` feature switches the host sets. User configuration also uses `CLAUDE_CODE_*` (for example `CLAUDE_CODE_GIT_BASH_PATH`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`). Claude Code does not set `TERM_PROGRAM`; it reads it.
- **`/clear`**: `SessionStart` fires with `source: "clear"`. Whether `session_id` changes is not documented; it is checked against the installed CLI in task C4.
- **Prompt length**: no documented limit. Windows limits a whole command line to 32,767 UTF-16 code units (`CreateProcess`).
- **npm 11 install scripts**: `npm ci` warns that `better-sqlite3`, `node-pty` and `electron-winstaller` have install scripts not covered by `allowScripts` in `package.json`. In npm 11.19 the field is advisory; the docs say a future release will block unreviewed scripts. `better-sqlite3` and `node-pty` ship win32-x64 prebuilds that load in Electron 45 without their install scripts: `npm run smoke:native` passes after `npm ci` in a fresh worktree.
- **CI flake**: run 46493111743, attempt 1. `createWorktree` (test line 378, the first create) threw `git worktree add failed: ` with an empty stderr. `runGit` maps a timeout to code -1 with a "timed out" text, so this was a non-zero numeric exit with no output. `git` prints `fatal:` text for its own errors, so the most likely cause is git.exe dying before it ran (a Windows status code such as `0xC0000142`, DLL init failed, under parallel process load). The same log shows many node-pty "AttachConsole failed" lines. The error text did not include the exit code, so the cause is not proven yet.

## Design

Each item has an id used in the plan. "Lead decision" marks calls the lead made on the user's behalf (user rule 2026-11-30: decide where sensible).

### Lane A: git and worktrees

**A-posture: git posture in `runGit`.** Every git call runs with:
- `-c core.longpaths=true` before the subcommand.
- Env: `GIT_TERMINAL_PROMPT=0` (as today), `GIT_OPTIONAL_LOCKS=0`, `GCM_INTERACTIVE=never`, `LC_ALL=C` (stable English messages; `BUSY` and other regexes depend on them), `SSH_ASKPASS_REQUIRE=never`, and `GIT_ASKPASS`, `SSH_ASKPASS` removed. Lead decision: also `-c core.askPass=` (empty) so a configured askpass helper is not run either.
- `stderr` stays git's raw output. Where an error message is built from a failed call and stderr is empty, it names the exit code instead (hex for codes at or above 0xC0000000, which are Windows status codes).
- The posture also reaches the user's own git hooks and filters during `worktree add` (post-checkout, Git LFS). With `GCM_INTERACTIVE=never` an expired HTTPS login becomes a fetch failure; its message says "Sign in with git in a terminal, then try again."

**A-isolate: tests isolated from the machine's git config.** A Vitest `globalSetup` creates one config file (user Demo, `demo@example.test`) and deletes it in its teardown; it sets `GIT_CONFIG_GLOBAL` to that file and `GIT_CONFIG_NOSYSTEM=1` for every test file, and the `git()` fixture helper inherits the same env. The per-file `isolatedGitEnv()` calls go away. Lead decision: setup file instead of per-file opt-in, so a new test file cannot forget it.

**A-flake: root cause of the CI flake (F17).** First make the failure explain itself (A-posture's exit code in the error text), then reproduce under load locally: run the git-heavy test files with high parallelism repeatedly and record exit codes. Time box: 60 minutes. Fix the cause, not the symptom. Expected outcomes and their fixes:
- Exit code is a Windows status code (process start failure under load): process-heavy tests get their own Vitest project with fewer workers (A-split), and `runGit` reports the crash as "git crashed while starting (code 0xC0000142)" instead of an empty message. No retry.
- Exit code is 128 with lost output, or a lock file (`index.lock`, `worktrees/<name>/locked`): fix the race in the code or the test.
- Not reproducible within the time box: ship the diagnostics, record the hypothesis and the evidence in `docs/progress.md` under Gotchas, and move on. CI will then show the exit code next time.

**A-locked: `git worktree add` killed leaves `locked initializing`.** `git worktree add` writes `locked` with the reason `initializing` before checkout and deletes it at the end. A kill or a timeout in between leaves a locked entry and maybe a half checkout with a detached or missing HEAD. Our own timeout and a git crash (A-flake) are the common causes, not an app crash: the start fails, the failed session row stays, and the user's only way forward is Remove.
- `listWorktrees` parses `locked` and its reason (porcelain: `locked` or `locked <reason>`) and `prunable`.
- "Our own half-made worktree": the entry's path is `<root>/.claude/worktrees/<task>` of a session that has no `session.started` event, and the entry is locked (any reason: an entry written by M1 code on a localized Git carries a translated `initializing`). For such an entry, both `createWorktree` (a resumed start) and the remove path unlock it, delete the folder, and let git reuse or drop the entry: create goes on through the existing "registered but folder gone" branch (`add --force`), remove through the existing partial-remove branch. The lock check runs before the branch check, because a killed add may not have set HEAD yet. No `git worktree remove --force`.
- Before any recursive delete, the folder's realpath must still be inside `<root>/.claude/worktrees` (a junction placed there is refused).
- Any lock on a worktree of a started session, or on a path outside `.claude/worktrees`: refuse and name the reason.
- `worktree add` gets its own timeout of 120 s (lead decision: a checkout of a large repository on a slow disk can pass 30 s; the default stays 30 s for other calls).

**A-stuck: a failed `worktree remove` leaves an unregistered folder that stays stuck.** When git unregisters the worktree but Windows keeps files busy, the next attempt finds an unregistered, non-empty folder and refuses forever ("not a worktree"). Today the service also runs `git status` inside that folder before it calls `removeWorktree`, which reports the main repository or exits 128, so the refusal names the wrong cause.
- Before it calls `git worktree remove`, `removeWorktree` writes a marker file `<git-common-dir>/orchtopus-removing/<task>` holding the worktree's admin id (its name under `.git/worktrees/`) and its HEAD commit. Lead decision: a marker in `.git` rather than a field in our event log, because the check must also hold after a crash between git and our log write.
- An unregistered, non-empty folder whose `.git` file and HEAD match the marker: delete the folder with a bounded retry (5 tries, as `removeEmptyFolder` does now, realpath check as in A-locked), then the marker. A marker that does not match, or no marker: refuse as today and name the folder, so the user can delete it by hand.
- The marker is deleted on every `'removed'` result and by `createWorktree` before `add`, so a stale marker can never authorize a later delete.
- A busy folder still ends in the existing `WINDOWS_BUSY` message; the next attempt resumes.

**A-check: one read-only check before the session stops.** `checkRemovable(root, path, copyList)` in `worktrees.ts` returns `ok`, `{ refused }`, `{ ignored, more, digest }`, `resume-marked` (A-stuck) or `never-started` (A-locked). `session-service.remove` calls it before it stops the session and drops its inline `isEmptyFolder` / `worktreeIsClean` pre-check. So a refusal (dirty, ignored files, foreign folder) leaves the session running, and the stuck and half-made cases reach their repair.

**A-ignored: `worktree remove` silently deletes ignored files.** `git worktree remove` deletes ignored files without asking (for example a `.env.local` the session wrote, or a build output).
- List ignored entries with `git status --porcelain -z --ignored=matching --untracked-files=normal` (`-z`, so non-ASCII paths are not quoted), entries starting with `!! `.
- Not counted: copy-list entries whose content still equals the main folder's (they are copies Orchtopus made). A copy-list folder counts as unchanged only when every file under it is unchanged. An ignored folder that git shows as one `!! dir/` line and that holds a copy-list entry is listed as the folder. Lead decision: everything else counts, including `node_modules`, because the rule is "never delete what the user did not see".
- When any remain: the remove is refused with a new error kind `ignored-files` and the list (first 20 entries, then "and N more"). The remove dialog shows the list and a second button **Remove with these files**, which sends `deleteIgnored: true`. Lead decision: one extra click instead of a hard refusal, because `node_modules` in a worktree is common and a refusal with no way forward would send the user to Explorer.
- `DELETE /v1/sessions/:id` takes `{ confirm: true, deleteIgnored?: { digest: string } }`; 409 with `{ kind: 'ignored-files', entries, more, digest }`. The digest is a sha256 of the sorted full list. When the list at remove time has another digest than the confirmed one, the answer is a fresh 409, so the user never confirms one list and loses another.
- `deleteIgnored` is part of the logged `session.remove` params and reaches `runRemove` on a resumed action, so a crash after the click does not lose the choice.

**A-split: Vitest in two projects.** `unit` (pure logic, default workers) and `process` (spawns git, node-pty, `sh`, the fake CLI or other children; capped workers, 30 s timeout as today). Both set `extends: true` so they inherit `globalSetup` and the timeouts. `npm test` runs `unit` first and `process` after it (`vitest run --project unit && vitest run --project process`), so the cap really lowers the load; `npm run test:unit` and `npm run test:process` run one each. Membership: an explicit list for `process` in `vitest.config.mts`, guarded by a pin test: every test file whose source matches `execFile|spawn|node-pty|createTempRepo` must be in the list, so a new process test fails deterministically instead of flaking. The worker cap comes from A-flake's measurement; without a measurement it is 2 (lead decision: half the 4 cores of `windows-latest`).

### Lane B: Claude launch and env

**B-path: find `claude.exe` on PATH in-process.** No `where` child process. The PATH walk of `findGitOnPath` moves into `src/main/exe-on-path.ts` as `findExeOnPath(name, pathValue, exists)`: absolute entries only, quotes stripped, `.exe` only. `findGitOnPath` becomes a one-line wrapper. `whereClaude` is removed; `resolveClaudeCommand` takes the PATH lookup and reads `PATH` case-insensitively from its `env` (a plain copy may hold `Path`). The "npm `claude.cmd` shim" hint is M2 work and not added here.

**B-env: `cleanEnv` drops an explicit list.** Replace the `CLAUDE_CODE_*` prefix rule with an explicit set of names (the documented and observed markers above, plus `CLAUDE_CODE_SSE_PORT`, which IDE integrations set) and the prefixes `CLAUDE_CODE_HOST_`, `CLAUDE_CODE_MESSAGING_`, `CLAUDE_CODE_SDK_`, `CLAUDE_AGENT_SDK_`, `CLAUDE_PREVIEW_`, plus `TERM_PROGRAM` and `TERM_PROGRAM_VERSION`. User configuration such as `CLAUDE_CODE_GIT_BASH_PATH` or `CLAUDE_CODE_USE_BEDROCK` passes. The list carries a comment with its sources. Lead decision: host feature switches seen in the desktop app session that are also documented as user settings (for example `CLAUDE_CODE_DISABLE_TERMINAL_TITLE`) pass, since a user can set them on purpose; only names that identify a parent session are dropped. Existing drops (`ANTHROPIC_BASE_URL`, `ELECTRON_RUN_AS_NODE`, `GIT_DIR` and friends) stay as they are.

**B-prompt: cap the first prompt.** The command line of `claude --bg` must stay under 32,767 code units.
- Schema and form: at most 16,000 UTF-16 code units (`string.length`, what zod counts) (lead decision: half the OS limit leaves room for paths, `--agents` JSON and plugin folders). The New session dialog shows the count when the text passes 15,000 and blocks Start above 16,000 with a plain message.
- The adapter computes the quoted command line length before the spawn and fails the start with "The start command is too long for Windows. Shorten the first prompt, or paste it after the session starts." when it would pass 32,000. A pending start logged earlier with a longer prompt (old max 100,000) fails on resume with the same message.

### Lane C: hooks and `api.json`

**C-launcher: the launcher fails closed in blocking modes, and clears `NODE_OPTIONS`.**
- When the executable or the helper is missing, the launcher exits 2 with a one-line stderr naming the cause and the way out ("Orchtopus is not installed at <exe path>, so the PR block cannot run. If Orchtopus is updating, try again in a moment; otherwise reinstall it, or start this session without Orchtopus."; the path is the one written into the launcher, escaped like today) in blocking modes, and 0 in all other modes. Blocking modes today: `pr-block` (a `PreToolUse` hook). The list lives in one place (`BLOCKING_MODES`) and the batch check is rendered from it.
- Consequence (call for the user, see the review page): this reverses the M1 rule "a removed Orchtopus never blocks a session". While the executable path is missing (an uninstall, or an updater that moves the install folder), every Bash and PowerShell call of a running session is blocked until Orchtopus is back. Lead decision, agreed by the starting lead session: accept it, because the PR block is the release gate and a silent pass is worse; `npm run package` builds a fixed folder today. The launcher cannot tell an update from an uninstall, so the message covers both. Backlog: point the launcher at a version-independent path before an auto-updater ships. The `launcher.ts` header comment changes with it.
- `set NODE_OPTIONS=` before the call, so a session cannot inject `--require` into the Orchtopus executable in Node mode.
- The helper itself already exits with `PR_BLOCK_FAIL_EXIT` on an internal error in `pr-block` mode, and the hook entry sets `onFailure: "block"`. Both stay; a test pins that the launcher passes the helper's exit code through.

**C-settings: `"disableAllHooks": false` in the `--settings` file.** One key in `buildSessionSettings`, with the precedence fact above in a comment and a test.
- Consequence (call for the user, see the review page): the key is one switch for all hooks. A user who set `disableAllHooks: true` in their own settings to silence their own hooks gets those hooks running again inside Orchtopus sessions. Lead decision, agreed by the starting lead session: accept it, because without it the PR block and every state signal are off, but never silently:
  - A new setup-check item `hooks-disabled` (status hint) when the user, project or local settings of the project set `disableAllHooks: true`: "Your Claude Code settings turn hooks off (<file>). Orchtopus sessions run hooks anyway, because the PR block and the session state need them." The setup check runs when a project is added and on demand.
  - The same line is added to the hints of every session start while the setting is on. Start hints do not reach the UI yet (M1 leftover "copy-list hints never reach the UI", planned for M2); until then the setup-check item is the visible notice.

**C-portfile: `api.json` writes.** One helper `writeFileAtomic(file, data)` in `src/main/fs-atomic.ts`: temp name `<file>.<random hex>.tmp` (16 random bytes, `crypto.randomBytes`), rename with `renameWithRetry` (moved there from `hooks/install.ts`), temp removed in `finally`. `port-file.ts` uses it, and so do `settings.ts` `replaceText` and `install.ts` `replaceFile` (two of the four temp-plus-rename copies the backlog lists).

**C-clear: update the session id after `/clear`.** Matching already falls back to the worktree path, so hook events still reach the session; what goes stale is the stored id that `open` uses to resume or attach. The task first checks against the installed CLI whether `/clear` changes `session_id` (a throwaway demo folder, one session, `/clear`, compare the `SessionStart` inputs). This writes one trust entry into the user's `~/.claude.json` and uses a little of the plan; the PR body reports both, and the temp folder is deleted after. If the id changes: a `SessionStart` envelope with `source: "clear"` matched by worktree path updates `claudeSessionId`, only when its time is newer than the last id change, and never from a spooled import (spooled envelopes come late and carry no token). The builder picks between the `hook.received` projection and a new event, preferring less code. If the id does not change: no code change; the lead records the observation in `docs/progress.md`.

### Lane D: repo tooling

**D-scripts: npm install scripts (F18).** Lead decision: deny all three in `allowScripts` in `package.json` (`"better-sqlite3": false, "node-pty": false, "electron-winstaller": false`). Reasons: the prebuilds load without the scripts (proved by `smoke:native` locally and in CI); approving would run `node-gyp rebuild` on machines without build tools and turn a working install into a failing one; a denial is explicit and stays correct when npm starts blocking. `electron-winstaller` only serves the Squirrel target, which `npm run package` (`--dir`) does not use. CI keeps `npm run smoke:native`, which fails if a prebuild stops loading. A short note in the README (Development).

**D-marketplace: `extraKnownMarketplaces`.** `.claude/settings.json` declares the marketplace of the already enabled `unslop@heydamir`: `{ "heydamir": { "source": { "source": "github", "repo": "heydamir/unslop", "ref": "<tag or commit>" } } }`, so a fresh clone can install it. Pinned to a tag or commit when `ref` accepts one (the builder checks the marketplace reference); otherwise unpinned with a note. The README says what the plugin does. security-reviewer reads it (a third-party plugin offered to every contributor).

**D-pins: Vitest pins the setup rules.** A tooling test (each rule with a minimum count, so an empty parse fails, and an in-memory planted-violation twin that proves the checker reports it) that fails when:
- an agent file in `.claude/agents/` lacks `model` or `effort`, has no mapping to a `CLAUDE.md` table row, or its pair differs from that row;
- an `[EV-…]` id cited in `CLAUDE.md` or an agent file has no row in `docs/evidence/claude-code-setup.md`;
- a command in the `CLAUDE.md` commands table is not an npm script in `package.json` (`npm ci` is an npm built-in; `npm test` maps to `test`), or `ci.yml` runs an npm script the table does not list.

**D-gate: pre-push privacy gate with gitleaks (F19).**
- The gate script lives in the repo at `scripts/git-hooks/pre-push` (POSIX sh, run by Git for Windows `sh`). `npm run hooks:install` copies it into `<git-common-dir>/orchtopus-hooks/pre-push` and sets the local `core.hooksPath` to that absolute folder. So every worktree, also on a branch made before the gate existed, pushes through the same installed copy, and a branch that edits its own copy of the script changes nothing until someone installs it again. `prepare` runs `hooks:install` outside CI. Lead decision: a copy in the shared git dir rather than a relative `.githooks`, because a relative hooks path fails open on every branch that lacks the folder. The threat model is accidents, not a hostile same-user process.
- What it scans: exactly the commits being pushed. For each stdin line `<local ref> <local sha> <remote ref> <remote sha>`: delete pushes (local sha all zeros) are skipped; a new branch (remote sha all zeros) or a remote sha not present locally scans `<local sha> --not --remotes`; otherwise `<remote sha>..<local sha>`. gitleaks runs `gitleaks git --log-opts="<range>"` with the repo's `.gitleaksignore`.
- Fails closed: when `gitleaks` is not on PATH, the push stops with "gitleaks is missing. Install it with `winget install Gitleaks.Gitleaks`, then push again."
- Optional local name list: when `%APPDATA%\Orchtopus-dev\private-names.txt` exists (outside the repo, never committed; read through `cygpath -u "$APPDATA"`), the commit messages and patches of the range (`git log --format=%B -p`, no author or committer lines) are checked for its lines, case-insensitive, with `\r` stripped and empty lines dropped. Lead decision: real names cannot live in a public repo, so the list stays on the machine; the privacy-reviewer agent still runs.
- Bypass only with the user's own `--no-verify`; agents never use it. The README says that `hooks:install` shadows a user's global `core.hooksPath` for this repository.

## Error handling

- Every refusal names the next step in one sentence (UI text style E32).
- No new retry around a failure whose cause is unknown. The bounded retries that stay: file renames and folder deletes on Windows busy errors.

## Testing

- Each item gets a failing test first (TDD), in the lane's own test files.
- Git tests run against real temp repos with isolated config. The killed-add state is created by writing the `locked` file by hand (the git layout is stable: `.git/worktrees/<name>/locked`).
- The launcher tests run the generated `.cmd` with a missing exe and a missing helper and check the exit codes per mode.
- C-clear and A-flake include one observation each against the real CLI or under load; their results go into the PR body.
- The pre-push tests use a fake `gitleaks` first on PATH that records its arguments, so the range logic runs in CI; one test with the real gitleaks may skip when it is not installed.
- A red-team review of this spec and plan (3 blocking, 12 should-fix, 11 nits) is folded in.

## Done when

1. Every item A-posture to D-gate is fixed with a test, or moved to `docs/backlog.md` with a reason.
2. `npm run check` is green locally and on `windows-latest` for every PR.
3. The CI flake has a named cause and a fix, or the diagnostics and a recorded hypothesis.
4. A push with gitleaks missing fails; a push with a planted test secret fails; a clean push passes.
5. PRs merged after code-reviewer (and security-reviewer for every task of lanes B and C, D-marketplace and D-gate) with no blocking findings; privacy-reviewer before every push.
6. `docs/progress.md` updated: items done, gotchas, the "Next" list without item 1.

## Left to the builder

Names of helpers and tests, the exact porcelain parsing, the list format inside `vitest.config.mts`, the wording of messages within the E32 style.
