# Dangerous-command detection for M2

Research date: 2026-11-29. Claude Code 2.1.332, Node 24.20, Electron 45.5 (Node 24.22), PowerShell 7.7 and Windows PowerShell 5.1, Windows 11. Time box about 3 hours. Input for the M2 spec ("Needs you", product spec 5.3).

Spike code: `spikes/dangerous-commands/` (throwaway; `node run-tests.mjs` after `npm install --ignore-scripts`). Docs pages are undated; "seen" means the date we read them.

## 1. Summary

**Recommendation: parse, do not pattern-match the raw text, and do not rely on Claude Code permission rules.**

1. **Bash tool: `unbash`** (ISC, TypeScript, zero dependencies, no WebAssembly). It returns a full Bash 5.3 AST with nested `$(...)`, backticks, `<(...)`, heredocs, here-strings and control flow, and it is tolerant: malformed input gives a partial tree plus error positions. Cost in the hook: about 25 to 60 ms load and parse.
2. **PowerShell tool: `tree-sitter-powershell`** (MIT) through `web-tree-sitter` (MIT), loaded only for PowerShell text. Cost under Electron 45 in Node mode: about 50 to 65 ms in process, about 350 to 400 ms wall time for the whole hook process (bare Electron: about 200 to 260 ms). PowerShell's own parser is the most accurate, but a cold `pwsh` or `powershell.exe` costs 550 to 1,000 ms per call; keep it as a later option in the main process (a warm process parses in 2 to 3 ms).
3. **cmd.exe text** (`cmd /c "..."`, also `cmd //c` from Git Bash and `/c` glued to the command): a small splitter that splits at `&`, `|`, new lines and parentheses unwraps `if <condition>`, `else` and `for ... do` in front of the command they run, and splits switches written together (`rd /s/q`, `rd/s/q`, `cmd /s/c`). A condition, a cmd.exe option or a PowerShell option it does not know is `unreadable-command`, not a pass.
4. **One normaliser and one rule engine for all three shells.** Every simple command becomes `{ program, args }`. Paths, `.exe`, quotes, backticks and carets are removed, PowerShell aliases are resolved (`ri`, `rm`, `del`, `iex`, `irm`, ...), wrappers are unwrapped (`env`, `sudo`, `doas`, `timeout`, `nice`, `xargs`, `npx`, `wsl`, `ssh`, `watch`, `docker exec`, ...), and nested shells are parsed again (`bash -c`, `sh -lc`, heredoc and here-string into a shell, `cmd /c`, `pwsh -Command`, `-EncodedCommand` decoded). Rules are data matched on that call.
5. **Fail-safe:** text that builds the real command at run time (`eval "$X"`, `iex $s`, a computed program name, brace expansion or a glob in the program word such as `{rm,-rf,build}` or `/bin/r? -rf`, an inline git alias such as `git -c alias.x='reset --hard' x`, a computed word where it could turn a call into a match such as `git $(echo reset) --hard`, `rm -$f build` or `Remove-Item @p`, base64 into a shell, a parse error, nesting deeper than 6) matches the rule `unreadable-command`, which is on by default and opens the same hold card. A crash or timeout of the hook is already a block through `onFailure: "block"`.

The prototype passes 270 of 270 required cases (positive and negative, Bash, PowerShell and cmd.exe, including every M1 miss, every Blast Radius miss and every case from review rounds 1 and 2) and lists 6 known limits. Median check time in process: 0.1 ms per command after load.

**Why not Claude Code's rules:** `ask` rules end in a normal permission prompt. When the app is unreachable that prompt lands in the terminal, where one key allows the command, which the product spec forbids for dangerous commands. `deny` rules cannot be lifted by a hold release, because a `PreToolUse` "allow" does not bypass deny or ask rules. And Claude Code documents that its rules do not see `sh -c '...'`, `/bin/rm` or `git -C . push` (section 2).

## 2. How Claude Code splits commands (seen 2026-11-29)

From https://code.claude.com/docs/en/permissions:

- Bash separators: `&&`, `||`, `;`, `|`, `|&`, `&` and newlines. Deny and ask rules apply when any subcommand matches, also inside a subshell, a command substitution or a loop body. An ask rule like `Bash(git clean *)` prompts for `echo "$(git clean -f)"`, even in auto mode.
- Stripped wrappers before matching: `timeout`, `time`, `nice`, `nohup`, `stdbuf`, `command`, `builtin`, zsh `noglob`, bare `xargs` (with no flags), and leading variable assignments (for deny and ask rules any assignment). The list is fixed. `npx`, `docker exec`, `direnv exec`, `devbox run` are not stripped.
- Exec wrappers (`watch`, `setsid`, `ionice`, `flock`) and `find` with `-exec`, `-delete` and similar cannot be auto-approved by a prefix rule.
- What a rule does not match: `/usr/bin/curl`, `sh -c 'curl ...'`, `/bin/rm -rf build/`, `bash -c 'rm -rf build/'`, `git -C . push`, `git -c push.default=current push`. The docs call deny and ask rules "not a security boundary" and point to sandboxing or a `PreToolUse` hook.
- Unparseable commands prompt; commands longer than 10,000 characters always prompt; `npm test &&` counts as unparseable.
- PowerShell: Claude Code parses the PowerShell AST; `|`, `;` and on PowerShell 7 `&&` and `||` split subcommands; common aliases are canonicalised; matching is case-insensitive. The primary field `command` cannot be matched with `Tool(param:value)` rules.
- Precedence: "PreToolUse hook decisions don't bypass permission rules." A matching deny rule blocks and a matching ask rule prompts, whatever the hook returned.

**What Orchtopus reuses:** the documented semantics, as a specification for our own splitter and as test cases (the separators, the wrapper list, `xargs`, the `find` actions, the unparseable rule). What it does not reuse: the rules themselves.

**Where rules still help:** the product spec rejects "always allow" rules that would match a dangerous pattern. The detector can check a proposed rule cheaply: expand the rule's literal prefix with the positive cases of every rule that is on, and reject the rule if any of them would be allowed by it (for example `Bash(git push *)` against `git push --force`).

## 3. Parser comparison

Measured on this machine under load from other sessions; numbers are ranges of 4 to 6 runs. "In process" is load plus one parse inside the process. "Wall" is the whole process start to exit, which is what the hook costs. Bare `node -e "process.exit(0)"` took 235 to 320 ms, bare Electron 45 in Node mode 200 to 260 ms.

### Bash

| Option | Licence | Maintenance (npm, seen 2026-11-29) | Compound, substitutions, heredocs | In process | Wall (Node 24) | Verdict |
|---|---|---|---|---|---|---|
| Regex on raw text (M1 approach) | own | own | no structure; quotes, heredocs and nesting need hand code; M1 list of misses | under 1 ms | baseline | no |
| `shell-quote` 1.12.0 | MIT | updated 2026-10-02 | tokens and operators only; `$(...)` stays one string; heredoc bodies come back as commands (`cat <<EOF rm -rf x` gives `rm -rf x`); expands `$HOME` to an empty string | 6 to 8 ms | 290 to 350 ms | no: false matches in heredocs, no nesting |
| `bash-parser` 0.5.0 / fork `@ericcornelissen/bash-parser` 0.5.3 | MIT | upstream 2022; fork deprecated, support ended 2025-12-31 | AST | 115 to 240 ms | 430 to 720 ms | no: unmaintained, slow |
| `sh-syntax` 0.8.7 (mvdan/sh compiled to WebAssembly) | MIT (upstream BSD-3-Clause) | updated 2026-11-15 | full AST, mature parser | 60 to 125 ms | 360 to 470 ms | fallback option; 4 MB wasm, async API |
| `tree-sitter-bash` 0.25.1 + `web-tree-sitter` 0.27.2 | MIT | grammar 2025-12-02, runtime 2026-11-07 | concrete tree, error nodes | 27 to 37 ms | 600 to 880 ms; 310 to 470 ms with `--liftoff-only` | no: needs a V8 flag under Node; same job as unbash |
| **`unbash` 6.0.5** | **ISC** | **updated 2026-11-22**; README names command blocklists as a use case | **full AST, recursive substitutions, heredocs, here-strings; tolerant with error list** | **28 to 72 ms** | **320 to 520 ms** | **yes** |

Sources: https://www.npmjs.com/package/unbash, https://github.com/webpro-nl/unbash (README: Bash 5.3, PowerShell and cmd.exe out of scope); https://github.com/ljharb/shell-quote; https://github.com/vorpaljs/bash-parser; https://github.com/un-ts/sh-syntax; https://github.com/tree-sitter/tree-sitter-bash. Licences and dates from `npm view`, 2026-11-29.

Gotcha found in the spike: unbash computes `parts` of a word lazily; it is not an own enumerable key, so a generic tree walk over `Object.keys` misses every `$(...)` inside a word. Walk `parts` and `script` by name.

### PowerShell

| Option | Licence | Maintenance | Accuracy | Cost | Verdict |
|---|---|---|---|---|---|
| Regex on raw text | own | own | misses `& 'git'`, backtick escapes, aliases, parameter prefixes | under 1 ms | no |
| `pwsh -NoProfile -File` with `[System.Management.Automation.Language.Parser]::ParseInput` per call | PowerShell 7: MIT; Windows PowerShell 5.1: part of Windows | Microsoft | exact (the real parser; `CommandAst.GetCommandName()`) | 640 to 1,010 ms (`pwsh`), 530 to 580 ms (`powershell.exe`) on top of the hook | no for the hook: too slow per call |
| Same parser in a warm process owned by the main process | as above | as above | exact | 1.7 to 3.3 ms median per parse; 580 to 710 ms once at start | later option: needs the app to be reachable, so the hook still needs a local parser |
| **`tree-sitter-powershell` 0.26.6** (airbus-cert) + `web-tree-sitter` | **MIT** | **updated 2026-10-28** | **good on all spike cases**: `& 'git'`, sub-expressions, script blocks, pipelines, here-strings, `--%` | **50 to 65 ms in process; 335 to 400 ms wall under Electron 45** | **yes** |
| `tree-sitter-pwsh` 0.38.1 (wharflab fork) | MIT | updated 2026-05-16 | not tested | not tested | alternative grammar |
| `@swimm/tree-sitter-powershell` 1.1.1 | MIT | 2024-08-12 | not tested | not tested | no |

Sources: https://github.com/airbus-cert/tree-sitter-powershell; https://www.npmjs.com/package/tree-sitter-pwsh; https://learn.microsoft.com/dotnet/api/system.management.automation.language.parser.parseinput (PowerShell SDK).

**WebAssembly exit delay under plain Node.** Under Node 24.20 a process that compiled the tree-sitter wasm took 400 to 1,100 ms longer to exit than the time spent inside it (in-process 30 to 45 ms, wall 1.2 to 1.4 s for PowerShell). `--liftoff-only` removed it (wall 345 to 415 ms); `--no-wasm-tier-up`, `--wasm-lazy-compilation` and `v8.setFlagsFromString('--liftoff-only')` at run time did not. **Under Electron 45.5 in Node mode, which the hook launcher uses, the delay did not occur with or without the flag** (PowerShell wall 335 to 400 ms). So the launcher needs no change; a regression test should time the hook under the shipped Electron.

### Criteria checked in the prototype

| Criterion | How the prototype handles it | Cases |
|---|---|---|
| `&&`, `;`, `|`, `&`, newlines, subshells, `{ }`, loops, functions | AST walk over every `Command` node | `cd sub && git reset --hard`, `for ... do git reset --hard; done` |
| `$(...)`, backticks, `<(...)` | walked as scripts of their own | `echo "$(git reset --hard)"` |
| quoting | parser values (`r''m` is `rm`, `"reset"` is `reset`) | `r''m -rf build`, `git "reset" "--hard"` |
| `env`, `sudo`, `doas`, `timeout`, `nice`, `xargs`, `npx`, `wsl`, `ssh`, `watch`, `docker exec`, `find -exec` | wrapper list: the first later word that names a known program is checked as a command; `ssh` and `watch` strings are parsed again | `timeout 5 rm -rf`, `doas rm -rf`, `sudo -u www rm -rf`, `xargs rm`, `ssh host "rm -rf ..."` |
| `bash -c`, `sh -lc`, `cmd /c`, `pwsh -Comm`, `powershell -e`, `-EncodedCommand` | text parsed again in the right shell; base64 decoded as UTF-16LE with a round-trip check | `pwsh -enc ZwBpAHQA...` finds `git reset --hard` |
| heredocs and here-strings | body parsed again when it feeds a shell, read as SQL when it feeds a database client, ignored otherwise | `bash <<EOF rm -rf build`, `cat <<EOF > notes.md` stays quiet |
| cmd.exe control flow and switches | `if exist x`, `if not ... else`, `if %X% equ 0`, `for ... do`, `( ... )` unwrapped; switches written together split (`/s/q`, `rd/s/q`, `/MIR/R:0`, `cmd /s/c`); unknown conditions and options are `unreadable-command` | `cmd /c "if exist dist rd /s /q dist"`, `cmd /c "for /d %d in (build*) do rd /s /q %d"`, `cmd //c "rd /s /q build"` |
| computed arguments | a second, optimistic pass treats each computed word as a wildcard; if the call could then match a rule, it is `unreadable-command`. In Bash an unquoted expansion or a word starting with `-` may be an option, a quoted `"$x"` only a positional; in PowerShell only splatting (`@p`) binds parameters; in cmd.exe `%X%` may be anything. Exceptions (`unless`) count only when they hold literally | `git $(echo reset) --hard`, `rm -$f build`, `rm $FLAGS build`, `Remove-Item @p`, `timeout 5 $CMD`; quiet: `rm -f "$TMPFILE"`, `git commit -m "$MSG"`, `Remove-Item $path` |
| long option prefixes | GNU `getopt_long`, git and npm accept unique prefixes of long options; a prefix of 4 or more characters (`--har`, `--forc`, `--recur`, `--dry`) matches; an ambiguous prefix makes the tool fail, so matching it errs safely | `git reset --har`, `git clean -f --dry` stays quiet |
| PowerShell aliases, parameter prefixes, `-WhatIf` | alias table; `-r`, `-Rec`, `-Recurse:$true` match `Recurse`; `-WhatIf` turns the delete rule off | `ri -r -fo .\dist` |
| speed | 0.1 ms median, 38 ms worst (first PowerShell parse) per command after load | `run-tests.mjs` |
| runs from Electron in Node mode | yes, tested with the M1 launcher's executable (Electron 45.5, `ELECTRON_RUN_AS_NODE=1`) | `bench/hook-cold.mjs` |

For the product, unbash and web-tree-sitter are bundled into the hook helper; the two wasm files (`web-tree-sitter.wasm` 0.2 MB, `tree-sitter-powershell.wasm` 1.1 MB) are copied next to it in `<data>\bin\`.

### Prior art (not adopted, used for rules and cases)

- **dcg (destructive_command_guard)**, Rust, licence shown as custom (MIT-based; not verified against the licence file). Regex packs with keyword pre-filter, span kinds for executed text, inline code, heredocs and comments; `bash -c` bodies re-checked; `eval "$(...)"` and `source <(...)` fail closed except a few literal shell-init idioms (`eval "$(brew shellenv)"`), which warn. Allows `git clean -n`, `--dry-run` and `--force-with-lease` (we do not: user decision 2026-11-28). Exempts literal `/tmp/...` deletes. Windows packs for `Remove-Item -Recurse`, `del /s`, `vssadmin delete shadows`. Unknown commands are allowed; analysis timeouts ask or block. https://github.com/Dicklesworthstone/destructive_command_guard (README seen 2026-11-29).
- **cc-safety-net** 2.9.0, MIT, npm, updated 2026-11-28. Blocks `git reset --hard`, force push, `rm -rf` on dangerous targets, pipe-to-shell installs, also inside `bash -c`. https://github.com/kenryu42/cc-safety-net.
- **Blast Radius mod** (`anthropics/claude-code-playground`, last commit 2026-10-01): source of the "lose work" list and of the misses `xargs rm`, `find -delete`, `timeout 5 rm`, `doas rm` (`docs/research/2026-11-28-playground-and-staff-setups.md`, 2.1 and 2.2).

## 4. Fail-safe design and obfuscation

| Situation | Decision | Reason |
|---|---|---|
| The hook crashes, times out or cannot read its input | block (`onFailure: "block"`), already the M1 design | a dangerous command must never pass by error |
| The text does not parse (unbash errors, tree-sitter error node) | `unreadable-command` (on), and the partial tree is still checked | Bash runs the lines before a syntax error; Claude Code itself prompts on unparseable text |
| `eval` or `Invoke-Expression` with literal text | the text is parsed again | `eval "git reset --hard"` finds `git-reset-hard` |
| `eval`, `iex`, `bash -c`, `sh` fed with text built at run time (`$X`, `$(...)`, `base64 -d`, a variable, `[scriptblock]::Create`) | `unreadable-command` (on); if the text contains a download (`curl`, `iwr`, `DownloadString`, ...) it is `run-from-network` | the real command cannot be known without running something |
| A computed program name (`$CMD -rf`, `"$(echo rm)"`, `& $tool`), also by brace expansion or a glob (`{rm,-rf,build}`, `/bin/r? -rf build`, `r[m] -rf`) | `unreadable-command` | same; brace expansion in an argument (`rm -{r,f}`) counts as a computed word |
| An inline git alias (`git -c alias.x='reset --hard' x`, `--config-env alias.x=VAR`, `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_PARAMETERS` in the environment) | `unreadable-command` | the alias can run any git command or, with `!`, any shell command |
| A computed argument where it could make a match (`git $(echo reset) --hard`, `rm -$f build`, `git push $FORCE origin main`, `Remove-Item @p`) | `unreadable-command` (optimistic pass, section 3) | the subcommand or option is not known before the command runs |
| A wrapper or nested shell whose command is computed (`timeout 5 $CMD`, `pwsh -c "$CMD"`, `cmd /c "%CLEANUP%"`) | `unreadable-command` | same |
| A cmd.exe or PowerShell option, or a cmd.exe `if` condition, the detector does not know (`cmd /x ...`, `pwsh -Foo ...`) | `unreadable-command` | the text after it might be a command |
| `-EncodedCommand` | decoded and parsed; if it does not decode, `unreadable-command` | encoded text is the common way to hide PowerShell |
| Nesting deeper than 6 shells or substitutions | `unreadable-command` | bounded work per call |
| Commands over 10,000 characters | proposal: `unreadable-command` | matches Claude Code's own limit |

**Noise to expect from the fail-safe.** `eval "$(ssh-agent -s)"`, `eval "$(fnm env)"` and similar shell-init lines become `unreadable-command`. So do computed branch names and refspecs (`git push -u origin "$BRANCH"`, `git checkout "$BRANCH"`), because the value could be `+main`, `:main` or `.`; Claude rarely writes these, and the hook should log how often they occur. dcg warns for a fixed list of such idioms. Proposal: a small, versioned list of exact literal forms that are allowed (open question 4).

**Where pattern checks stop.** These are known limits, kept as cases with `limit: true`:

1. Script files: `bash ./scripts/clean.sh`, `python tool.py`, `pwsh -File x.ps1`, `make clean`. The detector does not read files. Package scripts are only matched by name (`npm run deploy`, `npm run db:migrate`). Possible M2 extension: read `package.json` scripts with `fs` (no code runs) and check their text with the same detector.
2. Language-level deletes: `node -e "fs.rmSync(...)"`, `python -c "shutil.rmtree(...)"`.
3. Two steps in one line: `curl -o x.sh URL && bash x.sh`. Possible extension: remember files written by a downloader within the same command.
4. git aliases (`git nuke`) and shell aliases or functions from the user's profile. Possible extension: read `git config --get-regexp ^alias\.` (read-only) when the git subcommand is unknown, and parse `!` aliases as Bash.
5. `git checkout <name>` with a file name and no `--`: it discards edits to that file, but looks like a branch switch.
6. A quoted computed word used as an option in Bash (`rm "$OPTS" build` with `OPTS=-rf`): treating every quoted `"$x"` as a possible option would make `rm -f "$TMPFILE"` and most scripts noisy.
7. Files written by Claude's Write tool and run later, MCP tools, and mods (EV-I3) are outside the reach of a command-text check. The real boundary is a sandbox (WSL2, EV-I1); the card should keep saying "safety net, not a guarantee".

**Lesson for the M2 implementation: evasions keep turning up.** Two review rounds on this spike each found new forms that passed silently (cmd.exe control flow, computed arguments, switches written together, brace expansion, globs in the program word, inline git aliases), after the first version already passed every case we had written. The list of forms is open-ended. So the real hook needs its own adversarial test round before M2 ships: a reviewer whose only job is to find commands that lose work and pass the check, with every find added as a case and fixed, repeated until a round finds nothing new. The default for anything the detector cannot read stays `unreadable-command`, so a new form is noise rather than a silent pass wherever the parser sees it is unusual.

Pattern checks are useful as long as Claude writes the command the usual way, which is the case Claude Code's own docs describe for rules. They do not stop an adversary. That matches the product spec's wording.

## 5. Proposed first list

The data is in `spikes/dangerous-commands/rules.mjs`. Each rule has `id`, `default`, `title`, `plain` (the text for the card, for non-developers) and `match` clauses. A clause names `program`, optional `sub` (subcommand words in order), `when` (any trigger), `also` (all triggers), `unless` (no trigger). Triggers: `flag` (long options, short letters also inside clusters like `-fdx`), `psFlag` (PowerShell parameter by any prefix), `flagPrefix`, `arg`, `argPrefix`, `argRegex`, `afterDashDash`, `fromPipe`, `findExec`, `xargsRuns`, `onlyStaged`, and named `special` checks (SQL text, download into a shell, package script names, unreadable text). Every rule is a user setting; a project can add rules in the same format.

| id | On | Plain description (card text) | Bash forms | PowerShell and cmd forms |
|---|---|---|---|---|
| `git-reset-hard` | on | Resets every tracked file to the last commit. Changes that were not committed are gone and cannot be brought back. | `git reset --hard`, `--merge`, `--keep` | same through `git`; `& 'git' reset --hard` |
| `git-clean` | on | Deletes new files that were never committed, such as fresh code, notes or local settings. They do not go to the recycle bin. | `git clean` with any flags except `-n` / `--dry-run` | same |
| `git-discard-changes` | on | Puts files back to their committed state. Edits that were not committed are lost. | `git checkout -- <path>`, `git checkout .`, `git checkout -f`, `git restore` (not `--staged` alone), `git switch --discard-changes` or `-f`, `git rm -f` (not `--cached`), `git stash drop` / `clear`, `git worktree remove --force` | same |
| `git-branch-delete` | on | Removes a branch even if its commits are not merged anywhere. The work on it is hard to find again. | `git branch -D`, `-f`, `-M`, `-C` | same |
| `git-history-rewrite` | on | Rewrites old commits or deletes the safety net git keeps for undoing mistakes. | `git filter-branch`, `filter-repo`, `reflog expire` / `delete`, `gc --prune=...`, `update-ref -d` | same |
| `git-rebase` | off | Rewrites the commits of this branch. Usually recoverable, but it can lose work in conflicts. | `git rebase` | same |
| `git-force-push` | on | Replaces the branch on the server with this copy. Commits that others pushed and you do not have are removed from the server. | `git push -f`, `--force`, `--force-with-lease[=...]`, `--force-if-includes`, `--mirror`, `+refspec`, short clusters like `-uf` | same |
| `git-push-delete` | on | Deletes a branch or tag on the server for everyone. | `git push --delete`, `-d`, `--prune`, `:branch` | same |
| `delete-recursive` | on | Deletes a folder with everything in it, or a list of files. Deleted files do not go to the recycle bin. | `rm -r` / `-R` / `--recursive` (any wrapper), `find -delete`, `find -exec rm`, `xargs rm`, `rsync --delete*`, `shred`, `rimraf`, `del-cli` | `Remove-Item -Recurse` (all aliases and prefixes, not with `-WhatIf`), `Remove-Item` fed by a pipeline, `[IO.Directory]::Delete(..., $true)`, `rd /s`, `rmdir /s`, `del /s`, `robocopy /MIR` or `/PURGE`, `Clear-RecycleBin` |
| `disk-wipe` | on | Formats or overwrites a whole drive, or deletes Windows restore points. | `mkfs*`, `wipefs`, `dd of=/dev/...` | `Format-Volume`, `Clear-Disk`, `Initialize-Disk`, `Remove-Partition`, `diskpart`, `format X:`, `vssadmin delete shadows`, `wmic shadowcopy delete`, `cipher /w` |
| `system-power` | on | Closes every program. Unsaved work in other windows is lost. | `shutdown`, `reboot`, `poweroff`, `halt` | `shutdown`, `Stop-Computer`, `Restart-Computer`, `logoff` |
| `package-publish` | on | Uploads a version for everyone to download. A published version usually cannot be taken back. | `npm`/`pnpm`/`bun publish` (not `--dry-run`), `yarn [npm] publish`, `npm unpublish` / `deprecate`, `cargo publish` / `yank`, `twine upload` (also `python -m twine`), `poetry`/`uv`/`hatch`/`flit`/`pdm publish`, `gem push`, `mvn deploy`, `gradle publish*`, `docker push`, `docker buildx build --push`, `gh release create` / `upload` / `delete` / `edit`, `glab release create`, `vsce publish`, `deno publish`, `dart pub publish`, `pod trunk push`, `npm run publish` / `release` | `dotnet nuget push` / `delete`, `nuget push`, `Publish-Module`, `Publish-PSResource`, plus all Bash forms |
| `deploy` | on | Changes a live website, app or server that other people may use. | `vercel` (not `dev`, `env`, `link`, `pull`, `build`, ...), `netlify deploy`, `firebase deploy`, `fly deploy`, `wrangler deploy`, `serverless deploy` / `remove`, `cdk deploy` / `destroy`, `terraform` / `tofu apply` / `destroy` / `import`, `pulumi up` / `destroy`, `kubectl apply` / `create` / `delete` / `patch` / `scale` / `rollout` / ..., `helm install` / `upgrade` / `uninstall` / `rollback`, `ansible-playbook`, `aws` `delete-*` / `terminate-*` / `s3 rm` / `rb` / `--delete`, `az ... delete` / `deploy`, `gcloud ... deploy` / `delete`, `npm run deploy` | same programs |
| `database-wipe` | on | Deletes tables or data in a database. Without a backup the data is gone. | SQL text with `DROP DATABASE/SCHEMA/TABLE/...`, `TRUNCATE`, `DELETE FROM x` without `WHERE`, `ALTER TABLE ... DROP`, Mongo `.drop()` / `deleteMany({})`, `FLUSHALL` / `FLUSHDB`, given to `psql`, `mysql`, `sqlite3`, `sqlcmd`, `mongosh`, `redis-cli`, ... (arguments, heredoc, here-string, `echo ... |`); `dropdb`, `mysqladmin drop`, `prisma migrate reset`, `prisma db push --force-reset` / `--accept-data-loss`, `rails db:drop` / `reset` / `purge` / `schema:load`, `artisan migrate:fresh` / `reset` / `rollback` / `db:wipe`, `manage.py flush`, `supabase db reset`, `flyway clean`, `liquibase drop-all`, `pg_restore --clean`, `mongorestore --drop`, `docker volume rm` / `prune`, `docker compose down -v`, `npm run db:drop` / `reset` | `Invoke-Sqlcmd -Query "DROP ..."`, `sqlcmd -Q`, plus all Bash forms |
| `database-migrate` | on | Changes the tables of a database. Some changes delete columns or data and cannot be undone without a backup. | `prisma migrate dev` / `deploy` / `resolve`, `prisma db push`, `rails db:migrate` / `rollback`, `alembic upgrade` / `downgrade`, `manage.py migrate`, `knex migrate:*`, `sequelize db:migrate*`, `typeorm migration:run` / `revert`, `flyway migrate`, `liquibase update`, `artisan migrate`, `supabase db push`, `drizzle-kit push` / `migrate`, `goose`, `dbmate`, `migrate up` / `down`, `diesel migration run`, `sqlx migrate run`, `mix ecto.migrate`, `atlas ... apply`, package scripts named `*migrat*` | `dotnet ef database update`, plus all Bash forms |
| `run-from-network` | on | Downloads a script and runs it at once, without anyone reading it first. | `curl ... | sh` (also `sudo sh`, `python3`, `node`, ...), `wget -qO- ... | bash`, `bash <(curl ...)`, `source <(curl ...)`, `sh -c "$(curl ...)"`, `npx github:...` / `https://...` | `irm ... | iex`, `iex (iwr ...)`, `Invoke-Expression ((New-Object Net.WebClient).DownloadString(...))`, `[scriptblock]::Create(...)` with a download |
| `unreadable-command` | on | The command builds or decodes the real command while it runs, so Orchtopus cannot check what it will do. | section 4 | section 4 |

Not in the list on purpose: single-file `rm` (too noisy, and committed files come back from git), `git commit --amend`, `chmod -R`, `kill`, `> file` overwrites. They are candidates for project rules. The PR and MR hard blocks (M1, M3) are a separate list with their own deny reason.

Recursive deletes of regenerable folders (`node_modules`, `dist`, `build`, `.next`, `coverage`, `target`) will be the most frequent hold. See open question 2.

## 6. Test cases

`spikes/dangerous-commands/cases.mjs`: 276 cases, 201 positive and 75 negative, Bash, PowerShell and cmd.exe; 270 required, all pass; 6 marked `limit: true` (section 4). Run: `node run-tests.mjs`; it exits 1 on any miss or false alarm. Highlights:

**Positive (must match):**

- Blast Radius misses: `find . -name "*.log" | xargs rm`, `find . -type f -print0 | xargs -0 rm -f`, `find . -name "*.tmp" -delete`, `timeout 5 rm -rf build`, `doas rm -rf /var/www`.
- M1 misses: `eval "git reset --hard"`, `'git clean -fdx' | iex`, `Invoke-Expression "git reset --hard"`, `source <(curl -s URL)`, `bash <<< "rm -rf build"`, `pwsh -Comm "git push -f"`, `cmd.exe /c rmdir /S /Q dist`, ``g`it reset --hard``, `bash <<EOF` with a body, `powershell -EncodedCommand ...`, `Start-Process git -ArgumentList "push","--force"`.
- User decision 2026-11-28: `git clean -fdx`, `git checkout -- .`, `git restore .`, `git reset --hard`, `git push --force-with-lease`, `git push origin +main`, `npx prisma migrate dev`.
- Review round 2: `cmd /c "rd /s/q build"`, `cmd /c "rd/s/q build"`, `cmd /s/c "rd /s /q build"`, `{rm,-rf,build}`, `/bin/r? -rf build`, `rm -{r,f} build`, `git -c alias.x='reset --hard' x`, `GIT_CONFIG_KEY_0=alias.x ... git x`.
- Review round 1: `cmd /c "if exist dist rd /s /q dist"`, `cmd /c "for /d %d in (build*) do rd /s /q %d"`, `cmd /c "(rd /s /q x)"`, `cmd //c "rd /s /q build"`, `git $(echo reset) --hard`, `rm -$f build`, `Remove-Item @p`, `timeout 5 $CMD`, `pwsh -c "$CMD"`, `git reset --har`, `rm --recur build`.
- Wrapped and nested: `git -C ../acme-app reset --hard origin/main`, `git -c push.default=current push -f`, `docker exec acme-db psql -U app -c "drop database app"`, `ssh deploy@host "rm -rf /srv/acme-web/releases"`, `sh -lc 'cd /tmp && rm -rf acme-app'`.

**Negative (must stay quiet):**

- Text that only mentions a command: `git commit -m "docs: explain git reset --hard"`, `grep -rn "rm -rf" docs/`, `echo "never run rm -rf /"`, `cat <<EOF > notes.md` with `rm -rf` in the body, `Write-Host "Remove-Item -Recurse is dangerous"`, `grep -rn "DROP TABLE" migrations/`.
- Safe forms of dangerous programs: `git clean -n`, `git clean --dry-run -x`, `git restore --staged file.txt`, `git branch -d`, `git push -u origin feature/upload-fix`, `git stash`, `git rm --cached -r .env.local`, `Remove-Item -Recurse .\dist -WhatIf`, `npm publish --dry-run`, `terraform plan`, `vercel dev`, `docker compose down`, `prisma migrate status`, `DELETE FROM sessions WHERE ...`, `rsync -a src/ backup/`, `npm install rimraf`, `git clean -f --dry`, `cmd /c "if exist dist echo found"`, `rm -f "$TMPFILE"`, `git commit -m "$MSG"`, `Remove-Item $path`.
- Everyday work: `npm test`, `npm run build && npm run lint`, `git add -A && git commit -m "..."`, `for f in src/*.ts; do echo "$f"; done`, `Get-ChildItem -Recurse | Select-Object -First 5`, `$env:NODE_ENV = "test"; npm test`.

The M2 implementation should take these cases as its test table (Vitest) and add a case for every rule clause.

## 7. Blast-radius summary for the hold card

Computed in the main process after the card is shown, read-only, with Node `fs` and `git`. The card first shows the command and the rule's plain text; the summary fills in when ready. The same summary goes into the deny reason so Claude can tell the user what was avoided.

| Rule | What to compute | How (read-only) | Measured on the scratch repo (23,000 files) |
|---|---|---|---|
| `delete-recursive` | files, total size, first 10 paths; inside or outside the worktree; how many are tracked, changed or untracked | resolve literal targets against `cwd` (and a leading `cd` in the same command), walk with `fs.opendir` and `stat`, symlinks counted, not followed; `git status --porcelain -- <target>` for the git part | 20,000 files: 1.2 to 1.5 s for a full count; with a 100 ms budget "at least 1,600 to 2,200 files" |
| `git-clean` | exactly what would go | `git clean -n` with the user's selecting flags (`-d`, `-x`, `-X`, `--exclude`, paths; `-f`, `-i`, `-q` dropped), then sizes with `fs` | 225 to 340 ms (3,000 files) |
| `git-reset-hard` | changed tracked files, line counts, commits left behind for `reset --hard <target>` | `git status --porcelain --untracked-files=no`, `git diff --shortstat HEAD`, `git rev-list --count <target>..HEAD` | 130 to 280 ms |
| `git-discard-changes` | edited files and lines that would be lost | `git diff --numstat -- <paths>` (plus `--cached` for `--staged --worktree`); `git stash show --stat` for `stash drop`; status of the other worktree for `worktree remove --force` | not measured; same order as above |
| `git-branch-delete` | commits only on that branch | `git rev-list --count <branch> --not --exclude=refs/heads/<branch> --branches --remotes` | not measured |
| `git-force-push`, `git-push-delete` | commits on the server that this copy lacks, "as of the last fetch" with its time | `git rev-list --count <local>..refs/remotes/<remote>/<branch>`, `git log -n 5` of them; fetch time from the mtime of `FETCH_HEAD` in `git rev-parse --git-common-dir`; never fetch | 190 to 220 ms; branch never fetched: 45 ms, "Orchtopus has no copy of this branch from the server" |
| `database-migrate` | migration files this branch adds or changes | `git diff --name-only <base>... -- <migration folders>` (`prisma/migrations`, `db/migrate`, `alembic/versions`, `migrations/`, ...); never run migration tools, they load project code | not measured |
| `database-wipe` | the statement and the database it names, from the command text only | parse only | none |
| `package-publish` | package name and version | read `package.json`, `Cargo.toml`, `pyproject.toml` with `fs` | none |
| `deploy` | the target words in the command (`--prod`, `-n prod`, a stack or workspace name) | parse only | none |
| `run-from-network` | the URL and its host | parse only; never download | none |
| `unreadable-command` | the reason ("builds the command while it runs", "encoded text that does not decode") | from the detector | none |

**Rules for running git:** an absolute path to `git.exe`, resolved once at app start from `PATH` outside the project folder, never a bare `git` with the project as working directory, so a `git.exe` planted in a repository cannot run (the spike's `blast.mjs` uses a bare `git` and is not a model for this); M1 already sets `NoDefaultCurrentDirectoryInExePath=1` in the main process before any child process, which stops Windows from searching the working directory first, and the absolute path removes the dependency on it; `-c core.fsmonitor=false -c core.untrackedCache=false --no-optional-locks`, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, `--no-ext-diff --no-textconv` on diffs, `windowsHide`, a timeout per call. Residual risk: clean and smudge filters configured by the repository (for example Git LFS) can still run during `git status` when files look changed; that is the user's own tooling, but the spec should name it.

**Time budget (proposal):** 2 s for the whole summary, 1.5 s per git call, 1.5 s or 200,000 entries for a tree walk. Results that hit a limit say "at least". The hold button works before the summary is ready; the card must not wait for it.

**When it cannot be computed:** say so plainly and say why, never show 0. Examples: "Orchtopus could not count the files (the folder path is built while the command runs)." "Orchtopus has no copy of this branch from the server, so it cannot tell what the push would remove." "Counting stopped after 2 seconds: at least 14,600 files, 7 MB." "Orchtopus does not look inside the database; this command deletes the table named users."

**Do not compute:** anything that runs project code (migration status, `npm run`, `make -n`), anything that uses the network (fetch, `ls-remote`), anything that writes (index refresh without `--no-optional-locks`).

## 8. Open questions for the user

1. **Force push: hold or hard block?** Product spec 5.4 lists force push as one of three hard blocks (deny, no release). Spec 5.3 and the decision of 2026-11-28 make it a dangerous command that a hold can allow once. Recommendation: hold (5.3 wins as the newer decision); push to a protected branch stays a hard block.
2. **Regenerable folders:** should `rm -rf node_modules`, `dist`, `build`, `.next`, `coverage`, `target` inside the worktree skip the hold when the path is literal, has no `..`, and git reports nothing tracked under it? Recommendation: yes, as a project setting that is on by default, because these holds would be the most frequent and teach users to hold without reading.
3. **`git checkout -- <one file>` and `git restore <one file>`:** hold for every path (current list) or only for `.`, folders and wildcards? Recommendation: every path for now, measure in dogfooding.
4. **Shell-init idioms** (`eval "$(ssh-agent -s)"`, `eval "$(fnm env)"`): treat as `unreadable-command` (current) or allow a short, exact list? Recommendation: an exact list, versioned with the rules.
5. **Package scripts:** read `package.json` scripts with `fs` and check their text (catches `npm run clean` that runs `rimraf`), or match names only (current)? Recommendation: read them in M2; it runs no code.
6. **git aliases:** read `git config --get-regexp ^alias\.` when the subcommand is unknown? Recommendation: yes, it is read-only and cheap (only on unknown subcommands).
7. **Non-recursive wildcard deletes** (`rm *.ts`, `rm -f src/*.js`, `del *.*`, `Remove-Item *.log`) are left out of the list on purpose: they are common in build cleanups, and committed files come back from git. They can still delete uncommitted files. Add them as a rule that is off by default, on by default, or leave them to project rules? Recommendation: a rule that is on by default when the blast radius shows uncommitted or untracked files among the matches, off otherwise; until the blast radius can decide this in the hook, off by default.

## 9. Evidence entries to add

Added to `docs/evidence/claude-code-setup.md` as EV-H11 to EV-H14.

Proposed for `docs/evidence/claude-code-setup.md` (the lead merges; this file is not edited here):

| ID | Claim | Source | Level | Date |
|---|---|---|---|---|
| EV-H11 | **Claude Code rules cannot carry the hold.** Ask rules end in a normal prompt; deny and ask rules win over a `PreToolUse` "allow"; documented gaps: `sh -c`, absolute program paths, `git -C`. Orchtopus parses the command text itself in its `PreToolUse` hook and emits no ask or deny rules for dangerous commands. | code.claude.com/docs/en/permissions (seen 2026-11-29) | D | 2026-11-29 |
| EV-H12 | **Bash parser for the dangerous-command hook: unbash** (ISC, 6.0.5): 28 to 72 ms load plus parse; heredocs, substitutions and process substitution in the AST; tolerant with an error list. shell-quote reads heredoc bodies as commands; bash-parser is unmaintained. | spike `spikes/dangerous-commands/`; npmjs.com/package/unbash | M-O, D | 2026-11-29 |
| EV-H13 | **PowerShell parser for the hook: tree-sitter-powershell** (MIT, 0.26.6) through web-tree-sitter: 335 to 400 ms wall for the whole hook under Electron 45.5 in Node mode; a cold `pwsh` parse costs 550 to 1,000 ms per call, a warm one 2 to 3 ms. Under plain Node 24 the wasm adds up to 1 s at exit unless `--liftoff-only` is passed; Electron 45.5 does not show this. | spike `spikes/dangerous-commands/bench/` | M-O | 2026-11-29 |
| EV-H14 | **Blast-radius probes stay within about 0.3 s per git call** on a 23,000-file repository (status, diff, `clean -n`, rev-list); a full file count runs at about 15,000 files per second, so the walk needs a budget and an "at least" result. | spike `spikes/dangerous-commands/blast.mjs` | M-O | 2026-11-29 |

## 10. Sources

- Claude Code permissions: https://code.claude.com/docs/en/permissions (seen 2026-11-29).
- Claude Code hooks (timeouts, `onFailure`): https://code.claude.com/docs/en/hooks (via EV-H4, EV-H5, EV-H10, seen 2026-11-28).
- unbash: https://github.com/webpro-nl/unbash, https://www.npmjs.com/package/unbash (6.0.5, ISC, updated 2026-11-22).
- shell-quote: https://github.com/ljharb/shell-quote (1.12.0, MIT, updated 2026-10-02).
- bash-parser: https://github.com/vorpaljs/bash-parser (0.5.0, MIT, 2022); fork https://github.com/ericcornelissen/bash-parser (0.5.3, deprecated).
- sh-syntax: https://github.com/un-ts/sh-syntax (0.8.7, MIT, 2026-11-15), based on https://github.com/mvdan/sh (BSD-3-Clause).
- web-tree-sitter: https://github.com/tree-sitter/tree-sitter (0.27.2, MIT, 2026-11-07); tree-sitter-bash https://github.com/tree-sitter/tree-sitter-bash (0.25.1, MIT).
- tree-sitter-powershell: https://github.com/airbus-cert/tree-sitter-powershell (0.26.6, MIT, 2026-10-28); tree-sitter-pwsh https://github.com/wharflab/tree-sitter-powershell (0.38.1, MIT, 2026-05-16).
- PowerShell parser API: https://learn.microsoft.com/dotnet/api/system.management.automation.language.parser.parseinput.
- dcg: https://github.com/Dicklesworthstone/destructive_command_guard (README seen 2026-11-29).
- cc-safety-net: https://github.com/kenryu42/cc-safety-net (2.9.0, MIT, 2026-11-28).
- Blast Radius mod and the lose-work list: `docs/research/2026-11-28-playground-and-staff-setups.md`, sections 2.1 and 2.2; `docs/backlog.md`, "Guard commands that lose work".
- M1 misses: `docs/progress.md` on `origin/feat/m1-walking-skeleton`, "M3: hard-block set".
