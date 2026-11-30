# M2 check: Claude Code docs and changelog

- Date: 2026-11-29.
- Installed: Claude Code 2.1.332 (`claude --version`).
- Newest release: 2.1.332 (2026-11-24). No newer release in the CHANGELOG on `main` or on npm.
- Purpose: check the facts that M2 ("Needs you") builds on, and compare them with the earlier findings in `docs/spikes/2026-11-27-m1-claude-code-internals.md` (Q6, Q7, Q8, Q12, Q13), `docs/spikes/2026-11-28-mods-vs-hooks.md`, `docs/spikes/2026-11-28-cross-session-messaging.md` ("Setting") and `docs/evidence/claude-code-setup.md` (EV-H4, EV-H5, EV-H9, EV-H10, EV-I3, EV-I4).
- Method: read the Markdown source of each page (`<page>.md`). No settings changed, nothing installed, no `claude` run with a prompt.
- Labels: **Docs** (page URL), **Changelog** (version), **Observed** (one read-only run of `claude plugin validate --json` on a test mod in `spikes/mods-vs-hooks/mods/`), **Inferred** (neither; marked as such).

Pages read:

- https://code.claude.com/docs/en/hooks, /hooks-guide
- https://code.claude.com/docs/en/permissions, /permission-modes, /auto-mode-config, /settings-reference
- https://code.claude.com/docs/en/mods, /plugins/mods/admin, /plugins/mods/events, /plugins/mods/reference, /plugins/mods/create, /plugins/loading, /plugins/cli-reference
- https://code.claude.com/docs/en/cross-session-messaging, /agent-view, /managed-settings, /cli-reference
- https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md (raw file)

## Summary

The M2 design holds. Five things are new or different and need a decision or a test:

1. **A session can write and load its own mod.** In auto and bypass mode, a mod that Claude writes into `~/.claude/dev-mods/<session-id>/` loads at the end of the turn without asking. The pre-start mod check cannot see it. It can defeat the hold and the PR block like any other deciding mod.
2. **More deciding mod events.** Besides `tool.call`, `tool.check` and `tool.run`, there is `tool.judge` (decides in place of the auto mode classifier). `tool.check` runs before the `PermissionRequest` hook, so a mod's `allow` skips our card.
3. **Better mod detection.** `claude plugin validate --json` reports each hook with `pattern` and `isGate`. Use it instead of parsing text lines.
4. **Skill shell commands skip `PreToolUse`.** Inline `` !`cmd` `` commands in skills need the new `PreSkillShellCommand` hook (2.1.332). Older versions show a warning dialog when the settings name it.
5. **Questions can become cards.** `PreToolUse` fires for `AskUserQuestion`, and a hook can answer it with `allow` plus `updatedInput.answers`.

## 1. Hooks

### PermissionRequest

**Docs** (https://code.claude.com/docs/en/hooks#permissionrequest):

- Fires "when Claude Code is about to ask you for permission". It also fires "when it would otherwise auto-deny a call that can't prompt" (for example a `-p` run with no permission host).
- It does not fire for a sandboxed command's network request. Use `Notification` with `permission_prompt` for that.
- Matcher: tool name, as for `PreToolUse`.
- Input: common fields (`session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`, `prompt_id`, `scratchpad_dir`, `effort` where present), plus `tool_name`, `tool_input`, optional `permission_suggestions`, and `mcp_server` for MCP tools. No `tool_use_id`.
- `permission_suggestions` is not the list of options on screen. Some dialogs ignore it, and "Yes, and switch to auto mode" has no entry.
- Output: `hookSpecificOutput.decision` with:
  - `behavior`: `"allow"` or `"deny"`. The hook "can't approve what a deny rule refuses, unless a mod overrides the rule".
  - `updatedInput` (allow only): replaces the whole input. It is re-checked against deny and ask rules. `AskUserQuestion` and `ExitPlanMode` need it.
  - `updatedPermissions` (allow only): entries `addRules`, `replaceRules`, `removeRules`, `setMode`, `addDirectories`, `removeDirectories`, each with a `destination` (`session`, `localSettings`, `projectSettings`, `userSettings`).
  - `message` (deny only): tells Claude why.
  - `interrupt` (deny only): `true` stops Claude.
- Exit code 2 is not a decision on this event.
- `setMode` to `bypassPermissions` is a no-op unless bypass was available at launch, and also when `disableBypassPermissionsMode` is set.
- With a `--permission-prompt-tool` or SDK `canUseTool` host, hook and host run side by side; whichever decides first applies.

Auto mode and ask rules (**Docs**, https://code.claude.com/docs/en/auto-mode-config and /hooks#pretooluse-ask-decisions-in-auto-mode):

- Ask rules are evaluated before the classifier. "The classifier cannot auto-approve a matching action." So an ask rule produces a prompt, and with it a `PermissionRequest`, in auto mode.
- A `PreToolUse` hook's `"ask"` in auto mode normally goes to the prompt too, not to the classifier. Exceptions: protected paths and unsandboxed retries (the classifier can deny first), and `SubagentHandback` (no prompt).
- Not documented: whether `PermissionRequest` fires when auto mode pauses after repeated blocks and prompts again. By the event definition ("about to ask you") it should; not observed.

### PreToolUse decisions

**Docs** (https://code.claude.com/docs/en/hooks#pretooluse-decision-control):

- Four outcomes: `allow`, `deny`, `ask`, `defer`.
- `defer` works only in `-p` runs with a single tool call in the turn. In interactive sessions it logs a warning and is ignored. Not usable for Orchtopus PTY sessions.
- Precedence across hooks: `deny` > `defer` > `ask` > `allow`.
- `permissionDecisionReason`: for `ask`, shown in the prompt; for `deny`, shown to Claude; for `allow` and `defer`, debug log only.
- Deny and ask rules are evaluated whatever the hook returns. A hook `allow` cannot get past a deny rule (matches M1 R3).
- A hook `deny` holds in every mode, including `bypassPermissions` and `dontAsk` (hooks guide).
- `allow` does not skip the prompt for critical-path `rm`, `AskUserQuestion`, network-path reads, and some other cases listed under "Actions no mode auto-approves".
- `updatedInput` without a decision in auto mode can be denied with "a hook changed this call's input after auto mode reviewed it".

### Timeouts

**Docs** (https://code.claude.com/docs/en/hooks#common-fields, #timeouts):

- Default `timeout`: 600 s for `command`, `http`, `mcp_tool`. 30 s on `UserPromptSubmit`, `PreModelSwitch`, `PostModelSwitch`; 10 s on `MessageDisplay`. 30 s for `prompt`, 60 s for `agent`.
- No maximum is documented for `PreToolUse` or `PermissionRequest`. The only cap named is the 60 s `SessionEnd` budget.
- A hook that reaches its timeout is cancelled and its output discarded: "on most events a timed-out hook renders no decision".
- On `PreToolUse`, a timed-out hook does not block unless its failure blocks (`onFailure: "block"`).

### onFailure

**Docs** (https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails):

- Values `"continue"` and `"block"`. On `command` and `http` from 2.1.295; on `mcp_tool` from 2.1.328.
- Counts as a failure: cannot start; exit code other than 0 or 2 (even with JSON that allows); HTTP connection failure or non-2xx; MCP failure; timeout; invalid output (JSON that does not parse or fails the schema; for HTTP a 2xx body that is neither empty nor a JSON object).
- With `"block"`, a failure does what exit 2 does on that event. On `PreToolUse` it blocks the tool call. On `PermissionRequest` it **denies** the request.
- Exit 2 on `PreToolUse` blocks without `onFailure`. Exit 1 is a non-blocking error without `onFailure`, and a failure with `"block"`.
- No effect on `Stop`, `SubagentStop`, `TaskCompleted`, `TeammateIdle`, or on `async` hooks.
- Windows without Git Bash: a shell-form `PreToolUse`, `PermissionRequest` or `PreSkillShellCommand` hook with `onFailure` unset can block on any exit code other than 0 or 2. The docs recommend exec form (`command` plus `args`) with `"onFailure": "block"`.
- HTTP hooks: a 2xx with empty body is "no decision"; a connection failure is a non-blocking error (https://code.claude.com/docs/en/hooks#http-response-handling).

### PermissionDenied

**Docs** (https://code.claude.com/docs/en/hooks#permissiondenied):

- Fires when the auto mode classifier denies a call, including denials with no verdict (a separate safety check refused the classifier's request, or its answer did not parse).
- Does not fire for a denied dialog, a `PreToolUse` block, or a deny rule.
- Input: common fields plus `tool_name`, `tool_input`, `tool_use_id`, `reason`, and `mcp_server` for MCP tools.
- `reason`: a policy or rule in brackets such as `[Destructive or Unwanted Actions]`; `Auto mode could not evaluate this action and is blocking it for safety…` for no verdict; `Classifier unavailable` for a model or server failure. Hooks get `Blocked by classifier` instead of `No reason provided`, without the `Auto mode:` prefix (/auto-mode-config).
- Retry: return `hookSpecificOutput.retry: true`. Claude Code adds a message that the model may retry; it does not reverse the denial. Ignored for no-verdict denials.
- **Changelog 2.1.331**: what `retry: true` tells Claude changed to "make the refused call again only if you asked for that call".

### Notification

**Docs** (https://code.claude.com/docs/en/hooks#notification):

| Matcher | When |
|---|---|
| `permission_prompt` | A tool approval or a sandbox network request has waited about 6 s. Each keystroke defers the timer in terminal sessions |
| `idle_prompt` | About 60 s after Claude finished, with no typing since and no background agent running. Not sent while waiting for a usage limit |
| `elicitation_dialog`, `elicitation_url_dialog` | An MCP form or URL request, after about 6 s without typing |
| `elicitation_complete`, `elicitation_response` | An MCP elicitation completes or its answer is sent |
| `agent_needs_input` | A background session starts waiting on input **while agent view is open in a terminal**. Also a teammate's setup question or the classifier billing notice |
| `agent_completed` | A background session finishes or fails, **only while agent view is open** |
| `auth_success`, `auth_storage_failure` | Sign-in done, or done but not saved |
| `quota_auto_resume_fired`, `_stale`, `_disabled` | Usage-limit wait ended (2.1.234+) |
| `plugin_notification` | A mod called `$.ui.notify` |

- Input: common fields plus `message`, optional `title`, `notification_type`.
- The hooks run even with desktop notifications off (`preferredNotifChannel`).
- They cannot block or change a notification.

### Questions: AskUserQuestion and Elicitation

**Docs** (https://code.claude.com/docs/en/hooks#askuserquestion, #tools-that-require-user-interaction, #elicitation):

- `PreToolUse` and `PermissionRequest` match `AskUserQuestion`. `tool_input.questions` holds one to four questions with `question`, `header`, `options[{label, description}]`, `multiSelect`.
- A hook can answer: `permissionDecision: "allow"` with `updatedInput` that echoes `questions` and adds `answers` (question text to label; multi-select joined by commas). `allow` alone is not enough.
- `Elicitation` fires when an MCP server asks for input. Input: `mcp_server_name`, `message`, optional `mode` (`form`, `url`), `url`, `elicitation_id`, `requested_schema`. A hook can answer it and skip the dialog; exit 2 declines.
- `claude agents --json`: `waitingFor` is `permission prompt`, `input needed` (a question from Claude or an MCP request), `sandbox request`, `worker request` or `dialog open` (https://code.claude.com/docs/en/agent-view#list-sessions-as-json).

### Stop and SubagentStop

**Docs** (https://code.claude.com/docs/en/hooks#stop-input, #subagentstop-input):

- Stop input: `stop_hook_active`, `last_assistant_message`, `background_tasks[]` (`id`, `type`, `status`, `description`, `command`, `agent_type`, `server`, `tool`, `name`), `session_crons[]` (`id`, `schedule`, `recurring`, `prompt`), plus `permission_mode` and `effort`.
- SubagentStop adds `agent_id`, `agent_type`, `agent_transcript_path`. `background_tasks` and `session_crons` are scoped to the parent.
- No field says "the turn ended with a question". Not documented. Detection has to come from `last_assistant_message`, the transcript, or `agents --json` (`blocked` vs `done`).
- Stop does not fire on user interrupt; API errors fire `StopFailure` (with `error` such as `rate_limit`, `server_error`).
- Cap: 8 consecutive continuations by Stop hooks (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`).

### PreSkillShellCommand (new)

**Docs** (https://code.claude.com/docs/en/hooks#preskillshellcommand), **Changelog 2.1.332**:

- `PreToolUse` does not fire for injected skill commands (`` !`cmd` `` or ` ```! ` blocks). This event does.
- Matcher `Bash|PowerShell`. Use a non-async `command`, `http` or `mcp_tool` hook with `onFailure: "block"`.
- It can only block. `ask`, `defer` or `updatedInput` block the command too.
- It runs in `bypassPermissions` mode too.
- On 2.1.331 and older, a settings file that names the event opens a warning dialog at every interactive start.

## 2. Permissions, modes, auto mode

### Ask rules

**Docs** (https://code.claude.com/docs/en/permissions#manage-permissions):

- Order: deny, then ask, then allow. First match wins; specificity does not change the order.
- An ask rule prompts even when a more specific allow rule matches, and even when a `PreToolUse` hook returns `allow`.
- Ask rules are in "Actions no mode auto-approves": they prompt in auto mode and in `bypassPermissions` (https://code.claude.com/docs/en/permission-modes#actions-no-mode-auto-approves).
- **Changelog 2.1.319**: an exact Bash or PowerShell ask rule is refused, not asked, when a broader deny rule covers the command.

### Bypass mode and Shift+Tab

**Docs** (https://code.claude.com/docs/en/permission-modes#switch-permission-modes):

- `Shift+Tab` cycles `default` → `acceptEdits` → `plan`, then the optional modes: `bypassPermissions` first, `auto` last. Cycling into `auto` needs no confirmation.
- `bypassPermissions` is in the cycle only if the session started with `--permission-mode bypassPermissions`, `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`, or `permissions.defaultMode: "bypassPermissions"` in user, `--settings` or managed settings. "You can't enter `bypassPermissions` from a session you started without it enabled."
- So a user cannot switch an Orchtopus session into bypass with `Shift+Tab` unless one of those applies. The user settings case is the one Orchtopus does not control.
- Prevention from `--settings`: `permissions.disableBypassPermissionsMode: "disable"`. Scope "any file"; "it works from any scope" (https://code.claude.com/docs/en/permissions#managed-settings). It also makes `--dangerously-skip-permissions` fail and ignores subagent `permissionMode: bypassPermissions`.
- Bash prompts offer **Yes, and switch to auto mode** in Manual and `acceptEdits` mode when auto mode is available. Not on prompts forced by an ask rule or a hook.
- `disableAutoMode: "disable"` (any file, also under `permissions`) removes auto from the cycle and makes `--permission-mode auto` start in Manual.
- `claude --bg --permission-mode bypassPermissions` is refused unless the bypass warning was accepted in user or managed settings.
- Built-in start mode in a terminal: `auto` from 2.1.283 (when auto mode is available); `default` for `-p`. A `--bg` session starts like a new `claude` session in that folder (https://code.claude.com/docs/en/permission-modes#which-mode-a-session-starts-in, /agent-view#permission-mode).

### Auto mode pauses

**Docs** (https://code.claude.com/docs/en/permission-modes#when-auto-mode-falls-back):

- 3 blocks in a row or 20 in total: auto mode pauses and Claude Code prompts again. Approving the prompted action resumes auto mode.
- The thresholds are not configurable. The total resets only when its own limit triggers. No-verdict denials do not count.
- User sees: a notification per block, and the action under **Recently blocked** in `/permissions` (approve with `r`). No-verdict blocks show no notification and no row.
- `-p` without a permission host: no prompt; the action does not run and Claude keeps working.
- Server-side review: after ten responses in a row with no verdict, the turn can stop.
- With `permissions.denyInsteadOfPrompting: true`, the turn ends after 20 refused calls in a row ("20 actions were refused and no work went ahead in between, so Claude stopped.") (/settings-reference).
- Critical-path `rm` in auto and bypass: the terminal prompt has a two-minute countdown, then denies. After three unanswered countdowns in a session, further ones are denied at once (#time-limits-and-denials-in-auto-and-bypasspermissions-modes).

### autoMode settings

**Docs** (https://code.claude.com/docs/en/auto-mode-config, /settings-reference#automode):

- Keys: `environment`, `allow`, `soft_deny`, `hard_deny` (prose rules; include `"$defaults"`), `classifyAllShell` (Boolean, 2.1.193+).
- Read from user settings, managed settings, and the `--settings` flag. Not from project or local settings.
- Entries from all scopes are combined. `--settings` entries show read-only in the `/permissions` Auto mode tab.
- `claude auto-mode defaults | config | critique | reset`.

### Other new keys

- `permissions.denyInsteadOfPrompting` (2.1.319): deny instead of waiting on a prompt. Scope user, managed and `--settings`. It also removes `AskUserQuestion` and the plan tools, cancels unanswered elicitations, and skips permission hosts. A `PermissionRequest` hook can still approve (**Docs**, /settings-reference#permissions-denyinsteadofprompting).
- `permissions.blockWritesOutsideWorkingDirectories` (2.1.314) (**Changelog**).

## 3. Mods and plugins

### Tool events

**Docs** (https://code.claude.com/docs/en/plugins/mods/reference#tools, /plugins/mods/events):

| Event | When | Can return |
|---|---|---|
| `tool.call` | A tool is about to run | `next(e)`, `{ deny }`, `{ result }` |
| `tool.check` | Claude Code decides whether the call may run, after `tool.call` and `PreToolUse`, before the prompt, the classifier or a `PermissionRequest` hook | `next(e)` or `{ decision: allow / ask / deny, reason }` |
| `tool.judge` | Auto mode is about to ask its classifier (2.1.326+) | `next(e)` or `{ decision }` |
| `tool.run` | An allowed call is about to run (2.1.326+) | `next(e)`, `{ deny }`, `{ result }` |
| `tool.offer` | Claude's tool list is built (2.1.328+) | `next(e)` or `{ isOffered: false }` |
| `classic.<Event>` | A settings hook event, such as `classic.PreToolUse` | the event's own result |

- Order: managed `PreToolUse` hooks, then the mod chain, then all other `PreToolUse` hooks "after the last mod calls `next`". A mod that answers `tool.call` itself stops our hooks from running.
- A hook that throws or times out is skipped and the call goes on, unless the mod has a `.catch` handler.
- **Inferred** from the `classic.Stop` example ("Pass the event on, so Stop hooks in your settings files still run"): a mod's `classic.PreToolUse` or `classic.PermissionRequest` hook that does not call `next` keeps our settings hooks from running. Where the guard loads, these hooks of a user's mod never run (/plugins/mods/admin#know-which-hooks-of-a-users-mod-dont-run).
- **Changelog 2.1.321**: a mod's own `$.tool.call` and `$.mcp.call` raise no permission prompt, even under ask rules or in `dontAsk` and `-p`; deny rules and organization policy still apply.
- **Changelog 2.1.304**: `tool.check` can answer `decider: "person"`, so only a dialog or host can approve.

### Turning mods off for one session

**Docs** (https://code.claude.com/docs/en/plugins/loading#find-where-a-plugin-is-enabled, /settings-reference#enabledplugins):

- `enabledPlugins` sources, lowest to highest: `--add-dir`, `user`, `project`, `local`, `flag` (`--settings`), `managed`. "`true` force-enables and `false` blocks, and no other source overrides them" for managed.
- So `false` in `--settings` turns off a user, project or local plugin. A plugin force-enabled in managed settings cannot be turned off.
- A `--plugin-dir` plugin has the id `<name>@inline` and can be set to `false` in any settings file.
- `disableAllHooks` and `--safe-mode` still stop our own hooks (unchanged).

### Built-in guard and new guard options

**Docs** (https://code.claude.com/docs/en/plugins/mods/admin):

- `cc-plugin-sec-default` (`sec-default@builtin`) loads with managed settings, a `managed-mcp.json`, or a Team or Enterprise `/login` as the session credential. Not with an API key or `CLAUDE_CODE_OAUTH_TOKEN`. Unchanged.
- With the guard: a deny rule, an ask rule and a `PreToolUse` block still hold when a user's mod approves.
- Guard options, set only in managed settings under `pluginConfigs["cc-plugin-sec-default@builtin"].options`:
  - `allowManagedModsOnly`: refuses every user's mod, including `--plugin-dir` mods and mods Claude writes. Users' settings hooks keep working.
  - `allowModsToOverrideDenyRules`: lets users' mods approve past deny rules.
- These options are ignored in user, project, local and `--settings` files. So there is **no setting Orchtopus can pass that turns off only deciding mods**.
- **Changelog 2.1.328**: apps that embed Claude Code can switch on `allowManagedModsOnly`. The docs describe this path only through the Agent SDK `managedSettings` option (https://code.claude.com/docs/en/managed-settings#let-an-embedding-host-add-policy). No CLI flag is documented, so it is not open to a PTY host. Not documented for the CLI.

### Mods Claude writes in a session (new for us)

**Docs** (https://code.claude.com/docs/en/plugins/mods/create#ask-claude-for-a-mod):

- Claude writes a mod to `~/.claude/dev-mods/<session-id>/<name>/`, guided by the built-in `plugin-authoring` skill.
- In `default` and `acceptEdits`, each file needs approval (protected path), then a question turns on hot reloading.
- In **auto and bypass mode**, hot reloading turns on without asking, and the mod loads when the turn ends.
- On resume, mods already in that folder can load without asking.
- They do not load in `dontAsk`, in a `-p` run in `default` or `acceptEdits`, in an untrusted folder, or with `--safe-mode`, `--bare`, `disableAllHooks` or the managed block.
- Not documented: the plugin id of such a mod, and whether `enabledPlugins: false` in `--settings` can stop it.

### Other loading facts

- `CLAUDE_CODE_PLUGIN_DIRS` (environment, or `env` in `~/.claude/settings.json`) loads plugin folders like `--plugin-dir` (**Docs**, /plugins/mods/reference#settings-and-environment-variables). Whether `claude plugin list --json` shows them is not documented.
- A repository's `.claude/skills/<name>/` plugin loads only after workspace trust, and only from the session's primary working directory (**Docs**, /plugins/loading#plugins-shared-through-a-repository).
- `prependPlugins` is read from user settings on a machine with no managed settings and no Team or Enterprise login (**Docs**, /plugins/mods/reference).

### `claude plugin list --json` and `claude plugin validate`

**Docs** (https://code.claude.com/docs/en/plugins/cli-reference#plugin-list, #plugin-validate):

- `plugin list --json`: one object per installation with `id`, `version`, `scope`, `enabled`, `installPath` always; plus `projectPath`, `projectEnabled`, `errors`, `notes`, `errorDetails`, `noteDetails`, `readFromFolder`, `hasUserConfig` when they apply. Ids: `name@marketplace`, `name@inline` (session-only, only when the flag is in the same command), `name@skills-dir`, `name@synced`. Scopes: `user`, `project`, `local`, `managed`, `session`, `synced`.
- `plugin validate <path> --json` (2.1.259+): `success`, `strict`, `target`, `manifest`, `contents[]` with `errors`, `warnings`, `notes`, `gatingHooks` (2.1.290+), `modules` (2.1.326+), `wasm`; top-level `provides`, `hosts`, `advice`. Exit 0 pass, 1 fail, 2 validator error.

**Observed** (`claude plugin validate ./mod-check-allow --json`, 2.1.332, the spike's test mod):

- `contents[0].modules[0].hooks[0]` = `{ "pattern": "tool.check", "matcher": {…"Bash"…}, "isGate": true, "hasCatch": false }`.
- `contents[0].gatingHooks[0]` names the same hook.
- `modules[0].uses.events` lists `["tool.check"]`, `uses.calls` lists `["ui.log"]`.
- For the classic plugin `plugin-hook-allow`, `provides.hooks` lists `PreToolUse` and `PermissionRequest` command hooks, and `modules` is empty.
- Not checked: whether `tool.judge`, `tool.run` or `classic.PreToolUse` hooks are marked `isGate`.

## 4. Cross-session messaging

**Docs** (https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages, #the-sessions-inbox-socket; /settings-reference#crosssessioninbound):

- Values `accept`, `hold`, `refuse`. Unchanged.
- Unset: Claude Code decides from permission-mode classes. Bypassing (and plan with bypass available, in interactive terminal sessions) is one class; auto, `acceptEdits`, `dontAsk` and Manual are "prompting".
  - Prompting receiver: delivers, unless the sender says it bypasses.
  - Bypassing receiver: holds, unless the sender also bypasses.
- Own-child rule: with no value set, a message verified as coming from the session's own child process is delivered. On native Windows the only proof is the exported `CLAUDE_CODE_MESSAGING_TOKEN` in the auth line. Unverifiable messages are treated as asserting no class, so a bypass receiver holds them.
- Precedence: managed, then `--settings`, then user; first value found applies. A project or local value applies only if stricter. `--settings` or managed hides the `/config` row.
- Held by default in a background session with no terminal attached: the dialog stays open past `dialogExpiry`. Held by explicit `hold`: no expiry; delivered when an `accept` applies later. At most 100 held messages.
- **Changelog 2.1.332**: "Always deliver" added to the prompt for held messages. Not documented on the page; what it writes, and where, is not documented.

This matches the earlier findings. The open question from the messaging spike (does an unset bypass session deliver an Orchtopus send with the hook token) is still open; the docs say yes by the own-child rule.

## 5. Changelog 2.1.300 to 2.1.332

Filter: entries that touch hooks, permissions, auto mode, mods or plugins, background sessions, `claude agents`, notifications or cross-session messaging. Left out: UI-only fixes in `/plugin` and `/permissions` dialogs, VS Code, Desktop, Code Mode, self-hosted runner, Claude Tag, marketplace and install mechanics.

### Hooks

- 2.1.332: Added `PreSkillShellCommand`; older versions show a dialog for a settings file that names it.
- 2.1.332: Fixed freezes with a hook that prints without end, and with very large hook logs (text cut at about 50,000 characters).
- 2.1.332: Fixed a `PreToolUse` hook's ask reason missing on Read, Grep, Glob, Edit and Write prompts.
- 2.1.331: Fixed `PermissionRequest` hooks not saving `Skill(name:*)` allow rules outside local settings.
- 2.1.331: Changed what `PermissionDenied` `retry: true` tells Claude.
- 2.1.330: Fixed environment variables from a `SessionStart` hook being lost with `-p --continue`.
- 2.1.329: Added a trust dialog warning that says where a folder's hooks are declared.
- 2.1.329: Changed Stop and SubagentStop to list a Monitor's script as `monitor` in `background_tasks`.
- 2.1.328: Added `onFailure: "block"` for `mcp_tool` hooks.
- 2.1.328: Added `CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME`.
- 2.1.328: Changed managed `PostToolUse` hooks to not fire for calls refused before they ran.
- 2.1.328: Changed a command rewritten by a `PermissionRequest` hook to a sandbox-excluded command to run outside the sandbox.
- 2.1.327: Fixed `/hooks` leaving out hooks given by `--settings`.
- 2.1.327: Fixed failing SubagentStop hooks in background agents showing nothing.
- 2.1.326: Changed a hook's `"decision": "block"` to hold in more cases.
- 2.1.326: Improved hook failures in the transcript (red), and the error when a `PreToolUse` hook exits 127.
- 2.1.326: Improved how `updatedInput` is kept when several hooks answer.
- 2.1.326: Changed `allowedHttpHookUrls` and `httpHookAllowedEnvVars` for managed hooks; HTTP hooks ignore `Content-Length` and `Transfer-Encoding` in `headers`.
- 2.1.326: Changed commands rewritten by a permission hook to stay sandboxed if the original was checked as sandboxed.
- 2.1.323: Changed: a permission check that fails with an error after a `PreToolUse` `allow` is decided as if no hook answered.
- 2.1.323: Changed: a permission check that fails on input a `PermissionRequest` hook rewrote asks again, or refuses where nobody can answer.
- 2.1.321: Fixed a `PreToolUse` `ask` being lost when another hook's `defer` could not be honored.
- 2.1.317: Added `onFailure: "block"` for Agent SDK callbacks.
- 2.1.316: Fixed PowerShell hooks not blocking on exit 2 for some command forms.
- 2.1.314: Fixed hooks matching Bash not running on Monitor's shell commands (they can block or ask, not approve).
- 2.1.312: Changed prompt and agent hooks to run at most 24 at a time per session.
- 2.1.311: Fixed SubagentStop firing about twice a minute per running subagent.
- 2.1.310: Windows: Fixed `PreToolUse` and `PermissionRequest` hooks letting a call through when Git Bash is missing and the command is only quoted strings.
- 2.1.309: Fixed PowerShell hooks not blocking on exit 2, and Windows `PreToolUse` and `PermissionRequest` hooks with `"shell": "powershell"` failing open without Git for Windows.
- 2.1.304: Fixed a `PreToolUse` deny reason being replaced by an SDK callback's timeout error.
- 2.1.301: Fixed the prompt for a plugin or skill hook's `ask` not naming its source.
- 2.1.300: Changed `updatedInput` from `PreToolUse` and `PermissionRequest` to be validated like Claude's own input: unknown keys dropped, rejected input denies the call.
- 2.1.300: Fixed SessionEnd hooks sometimes not running on exit with a background command.

### Permissions and auto mode

- 2.1.332: Improved `/permissions` to refuse a rule that would be skipped at the next start.
- 2.1.331: Fixed auto mode sometimes refusing Claude's call to stop a `/loop`.
- 2.1.330: Fixed background sessions sometimes waking in their previous permission mode after a plan approval.
- 2.1.329: Changed auto mode to run `git status` less often; a discarding git command may be blocked until the tree is checked.
- 2.1.329: Fixed auto mode asking to `rm` a symlink that points outside the working directory.
- 2.1.328: Added auto mode for some 4.6 models on third-party providers.
- 2.1.327: Changed auto mode's billed-classifier fallback notice: an upcoming release removes the fallback; such actions will be asked or denied.
- 2.1.327: Changed auto mode to ignore more package-runner allow rules (`Bash(pnpm dlx *)`).
- 2.1.327: Changed `blockReadsOutsideWorkingDirectories` to ask about or refuse more Bash commands.
- 2.1.327: Changed what counts as inside a working directory; some paths now ask.
- 2.1.327: Changed `ExitWorktree` to ask before removing a worktree that may hold unsaved work.
- 2.1.327: Changed a subagent resumed by a sibling's message to follow the session's permission settings.
- 2.1.326: Changed auto mode to stop some shell commands that ran before, to ignore some wildcard allow rules, and to judge allow rules with a Windows backslash path.
- 2.1.326: Changed some tool calls in bypass mode to ask, or be denied where nobody can be asked.
- 2.1.326: Changed the Bash and PowerShell checks to ask before more commands (sign-in files, very long values).
- 2.1.326: Changed `--add-dir` to show the trust prompt for an untrusted folder; `claude --bg` refuses such a folder.
- 2.1.326: Fixed auto mode staying on its local classifier because of a stale saved value.
- 2.1.325: Fixed relative deny and ask rules not covering the project after a `cd`.
- 2.1.325: Fixed some deny and ask rules not applying to certain Bash commands, and a compound-command gap.
- 2.1.325: Changed sandboxed Bash commands to follow the normal permission flow by default (`sandbox.autoAllowBashIfSandboxed: true` restores the old way).
- 2.1.325: Changed scheduled tasks and `/loop` to ask before running a skill that declares `allowed-tools` or hooks.
- 2.1.323: Fixed `--permission-mode auto` or `defaultMode: auto` starting in a more permissive mode when auto mode was unavailable; now Manual.
- 2.1.323: Fixed many Bash permission gaps (wrappers such as `sudo` and `env`, attached wildcards, `lsof`, a wrong-folder `rm` check under bypass).
- 2.1.323: Changed the MCP sign-in tool to ask even in bypass and auto modes.
- 2.1.321: Fixed deny rules and protected-file prompts not applying to `cp` or `mv` into a directory.
- 2.1.319: Added `permissions.denyInsteadOfPrompting`.
- 2.1.319: Changed auto mode with telemetry or feature flags off: calls the server cannot check are asked about or denied.
- 2.1.319: Changed an exact Bash or PowerShell ask rule to be refused when a broader deny rule covers it.
- 2.1.319: Fixed `-p` exiting 0 in auto mode when actions were refused for lack of a safety check.
- 2.1.319: Fixed a Bash bypass through a crafted environment prefix, and a `sed` bypass in accept-edits and auto mode.
- 2.1.317: Added a notice when auto mode's check has no answer for a subagent's call.
- 2.1.314: Added `permissions.blockWritesOutsideWorkingDirectories`.
- 2.1.314: Improved auto mode's blocked-call messages (name the command, say Claude may retry).
- 2.1.314: Fixed auto mode listing a no-verdict call as blocked in `/permissions`.
- 2.1.307: Added the OpenTelemetry `claude_code.safety_event`.
- 2.1.302: Added `CLAUDE_CODE_AUTO_MODE_MODEL` for the client-side classifier.
- 2.1.302: Changed `-p` and SDK sessions with no mode to start in `default` on third-party providers, with telemetry off, or on a fresh install.
- 2.1.301: Added `classifier_verdict` and `permission_mode` to OpenTelemetry `tool_decision` events.

### Mods and plugins

- 2.1.332: Fixed interrupting a turn while a mod's `turn.step` hook waited showing an error.
- 2.1.331: Added `optionalDependencies` to plugin manifests.
- 2.1.330: Added the built-in mod `easel` (charts).
- 2.1.329: Fixed mods that list only some tools turning Code Mode off.
- 2.1.328: Added support for embedding apps to switch on `allowManagedModsOnly`.
- 2.1.328: Fixed a mod saved just after a turn began reloading mid-turn.
- 2.1.327: Changed restarted background subagents and self-starting turns to wait for plugins to load.
- 2.1.326: Changed edits in a session's mods folder to ask more often.
- 2.1.326: Changed enabled plugins with a malformed `plugin.json` display field to load, hooks included.
- 2.1.326: Changed some worktree sessions to skip some plugin settings; a notice names what was skipped.
- 2.1.325: Changed plugin loading to skip, and `plugin validate` to report, unsafe paths and links.
- 2.1.325: Changed nested `.claude/skills` in `--plugin-dir` plugins to not load from a session started above them.
- 2.1.323: Added `engines["claude-code"]` to `plugin.json`, type checking and `$` nouns to `plugin validate`.
- 2.1.323: Fixed a `tool.check` prompt naming every hooked plugin, and mods being able to reword Claude Code's own confirmation questions.
- 2.1.323: Changed `tool.list` hooks to apply to the model and every agent.
- 2.1.321: Changed mods Claude writes to turn on without asking in auto and bypass modes, and not to load in `dontAsk`.
- 2.1.321: Changed mods' own `$.tool.call` and `$.mcp.call` to raise no permission prompt, even under ask rules.
- 2.1.321: Changed headless sessions to reload mods in `.claude/skills` when their files change (`CLAUDE_CODE_PLUGIN_DIR_WATCH=0` turns it off).
- 2.1.318: Added a record of the answer to the question that turns on session-written mods.
- 2.1.304: Added `decider: "person"` and `e.isReadOnly` to `tool.check`.
- 2.1.304: Added a transcript line when a plugin that runs first skips one of your mod's hooks.
- 2.1.304: Changed `settings.read` hooks to see each settings layer.
- 2.1.304: Removed the `plugin validate` notes that predicted where a mod's hooks would run.
- 2.1.301: Changed a mod hook's `.catch` to run only when the hook itself throws or times out.

### Background sessions and `claude agents`

- 2.1.330: Fixed a running MCP task being reported as stopped when a session moves to the background.
- 2.1.327: Fixed `claude agents` and `claude rm` refusing to remove a pushed session when its worktree has a top-level `HEAD` entry.
- 2.1.327: Changed some pre-started background sessions to be discarded after an account change.
- 2.1.327: Changed some `--worktree` starts with a relative `--add-dir` above the launch folder to give a `--bg` session only the worktree.
- 2.1.326: Fixed background sessions losing a shell-exported LLM gateway; fixed `claude logs` painting over the terminal.
- 2.1.326: Fixed a background session being killed when the older session it resumed was opened, stopped or removed.
- 2.1.326: Changed `--bare --bg` on an unapproved API key to be refused; `--await-initialize` refused with `--bg`.
- 2.1.326: Changed agent view: quitting after `←` in an empty conversation ends that session.
- 2.1.325: Fixed background sessions on a claude.ai login using an API key from the background service's shell.
- 2.1.323: Fixed `claude agents` showing a status from an earlier turn after resume.
- 2.1.323: Fixed false "needs input" notifications in `claude agents` after replying to a blocked session, and repeated ones after a turn that ended with no text.
- 2.1.323: Fixed the move-to-background key in `claude attach`; Ctrl+B d needs d within 800 ms.
- 2.1.323: Fixed `claude --bg --safe-mode` asking about project MCP servers.
- 2.1.323: Several background sign-in fixes (named profiles, credential clearing); `/logout` in a background session now signs out every session on the computer.
- 2.1.321: Fixed `claude agents` ignoring `--permission-mode` and similar flags before `agents` when `--verbose` was also set.
- 2.1.319: Fixed agent view appearing to send a reply to a session waiting on a permission prompt.
- 2.1.317: Fixed a background session losing a just-made permission mode change when upgraded or retired.
- 2.1.311: Fixed a crashed background session not restarting while attached; `claude daemon stop --any` is the suggested recovery.
- 2.1.300: Fixed `claude daemon stop --any` reporting "stopped" for a stuck service; fixed `claude agents` PR status refresh.

### Notifications

- 2.1.323: Fixed false and repeated "needs input" notifications in `claude agents` (see above).
- 2.1.318: Fixed a duplicate notification when `PushNotification` lacked a status.
- 2.1.328: Fixed background notifications cutting into dialogs in fullscreen.

### Cross-session messaging

- 2.1.332: Added "Always deliver" to the held-message prompt.
- 2.1.328: Fixed fresh cloud and Remote Control sessions being unreachable from a session with Remote Control on.
- 2.1.323 and 2.1.321: Raised the number of messages a Desktop Code tab session can send before waiting (10, then 20, then 100,000).
- 2.1.317: Changed `SendMessage` to a running background agent to arrive earlier.

## Changes since 2026-11-28

| Topic | Earlier finding | Current docs or changelog |
|---|---|---|
| Built-in start mode (M1 Q12) | Auto by default was "the observed default on this machine, not a documented default" | Documented: terminal sessions start in `auto` from 2.1.283 when auto mode is available; `--bg` starts like a new session (Docs, /permission-modes, /agent-view) |
| PermissionRequest timeout and receiver down (EV-H4) | Fall-through to the terminal prompt is "our spike observation, not documented" | The generic rules now cover it: a timed-out hook "renders no decision"; an HTTP connection failure is a non-blocking error. Nothing specific to `PermissionRequest`. With `onFailure: "block"` a failure denies (Docs, /hooks) |
| PermissionRequest scope | Fires only when a prompt would appear | Also fires when Claude Code would auto-deny a call that cannot prompt (Docs) |
| PreToolUse outcomes | allow, deny, ask used | Four outcomes incl. `defer` (`-p` only, ignored interactively); precedence `deny` > `defer` > `ask` > `allow` (Docs) |
| Hook timeout maximum (M1 Q6) | Not found | Still not documented |
| `exit 1` with `onFailure: "block"` (M1 Q8) | Not tested; docs: blocks like a crash | Docs confirm: any exit other than 0 or 2 is a failure, even with JSON `allow` |
| Windows hooks | Not covered | Use exec form with `onFailure: "block"`; shell-form hooks without Git Bash can block (Docs); fail-open fixes in 2.1.309 and 2.1.310 (Changelog) |
| PermissionDenied (M1 Q13) | Payload from docs only | Same payload. `retry` is ignored for no-verdict denials; 2.1.331 changed what `retry` tells Claude |
| Notification types | Not covered | 14 types. `agent_needs_input` and `agent_completed` fire only while agent view is open in a terminal |
| Skill shell commands | Not covered | `PreToolUse` does not fire for them; `PreSkillShellCommand` (2.1.332) does |
| Questions | Not covered | `AskUserQuestion` can be answered from `PreToolUse` with `allow` and `updatedInput.answers` |
| Deciding mod events (mods spike, EV-I3) | `tool.call`, `tool.check`, `tool.run` | Also `tool.judge` (auto mode classifier). `tool.check` runs before a `PermissionRequest` hook. Inferred: `classic.PreToolUse` and `classic.PermissionRequest` can also keep our hooks from running |
| Mod detection (mods spike Q4) | Parse `hooks:` text lines of `plugin validate` | `plugin validate --json` gives `modules[].hooks[]` with `pattern` and `isGate` (Docs; Observed) |
| Session-written mods | Not covered | Claude can write a mod into `~/.claude/dev-mods/<session-id>/`; in auto and bypass mode it loads without asking (Docs; Changelog 2.1.321) |
| Other mod sources | `plugin list`, `--plugin-dir`, skills-dir | Also `CLAUDE_CODE_PLUGIN_DIRS` (environment or user `env`) |
| A setting for "deciding mods only" | None known | Guard options `allowManagedModsOnly` and `allowModsToOverrideDenyRules` exist, but managed only; ignored in `--settings`. SDK hosts can pass them (2.1.328); no CLI path documented |
| Mods' own tool calls | `$.process.run` bypasses hooks | Also `$.tool.call` and `$.mcp.call` skip prompts, ask rules and the classifier; deny rules still apply (Docs, Changelog 2.1.321) |
| Bypass mid-session | Not covered | Only reachable if enabled at launch; `permissions.disableBypassPermissionsMode` works from `--settings` (Docs) |
| Auto mode pause | Not covered | 3 in a row or 20 total, not configurable; prompts resume; critical-path `rm` prompt denies after two minutes in auto and bypass (Docs) |
| `crossSessionInbound` (EV-I4) | As documented | Unchanged. New "Always deliver" choice on the held-message prompt (2.1.332), not documented |
| Minimum version (EV-H10) | 2.1.295 floor, "not tested" below 2.1.332 | `PreSkillShellCommand` needs 2.1.332 and breaks older versions with a dialog; `tool.judge`, `tool.run` and `validate --json` `modules` need 2.1.326 |

## Consequences for M2

1. **Write the dangerous-command hold as exec-form command hooks with `onFailure: "block"`.** This is the documented way on Windows. Answer the park before the hook's own `timeout`, as EV-H5 says; nothing changed there.
2. **Add `PreSkillShellCommand` with the same danger check, `onFailure: "block"`, deny only.** It cannot hold or ask. Write it only when the installed version is 2.1.332 or later, or older versions show a dialog at every start.
3. **Detect deciding mods with `claude plugin validate --json`.** Treat a plugin as deciding if any hook has `isGate: true`, or its `pattern` is `tool.call`, `tool.check`, `tool.judge`, `tool.run`, `classic.PreToolUse` or `classic.PermissionRequest`. Keep `enabledPlugins: { "<id>": false }` in `--settings` as the switch. Test case: check that `isGate` covers `tool.judge`, `tool.run` and the `classic.*` events.
4. **Close the session-written mod gap.** Options for the spec:
   - deny rules in `--settings` for Write and Edit under `~/.claude/dev-mods/**`, plus the danger hook treating Bash writes there as dangerous;
   - watch `~/.claude/dev-mods/<session-id>/` and show "Claude wrote a mod in this session" with a stop button;
   - test whether `enabledPlugins: false` can stop such a mod (its id is not documented).
5. **Also check `CLAUDE_CODE_PLUGIN_DIRS`** in the environment Orchtopus passes and in the user's `env` settings, and clear it for Orchtopus sessions or warn. Test whether `plugin list --json` shows these plugins.
6. **No "deciding mods only" setting exists for us.** `allowManagedModsOnly` is managed-only. Keep the per-plugin switch-off from the mods spike. On a machine where the guard loads, tell the user that deny rules and our blocks hold against users' mods.
7. **Lock bypass for Orchtopus sessions that are not meant to bypass.** Put `permissions.disableBypassPermissionsMode: "disable"` in `--settings` for those sessions. This also covers a user whose own settings set `defaultMode: "bypassPermissions"`. Test it in a `--bg` session.
8. **Expect mode changes from inside the session.** `Shift+Tab` and "Yes, and switch to auto mode" can move a manual session to auto. Read `permission_mode` from every hook input and show the current mode on the session. If the user picks "manual only" for a project, pass `disableAutoMode: "disable"` in `--settings`.
9. **Permission cards in auto mode come from ask rules, hook `ask`, and the auto mode pause.** If M2 wants a card for a command class in auto mode, use an ask rule or a `PreToolUse` `ask`, not the classifier. When auto mode pauses (3 in a row or 20 total), cards appear for prompts again; show "auto mode paused" in the inbox.
10. **Use `PermissionDenied` for an "auto mode blocked" inbox entry**, with the command from `tool_input`. Offer "let Claude retry" through `retry: true` only for denials with a verdict; the hook must answer at denial time, so the user cannot answer later through this hook. A later retry needs a message to the session.
11. **Show `AskUserQuestion` as a question card.** Hold the `PreToolUse` hook on `AskUserQuestion`, show the questions, and answer with `allow` plus `updatedInput.answers`. Keep the terminal question as the fallback; test that the two do not race badly, as Q6 saw for permissions.
12. **Do not rely on `agent_needs_input` or `agent_completed`.** They fire only with agent view open in a terminal. Build "needs you" from our own hook events and `claude agents --json` (`state: blocked`, `waitingFor`). `permission_prompt` comes about 6 s after the prompt; `PermissionRequest` comes at once.
13. **Stalled detection:** there is no "asked a question" field on `Stop`. Use `agents --json` `blocked` versus `done`, `background_tasks` and `session_crons` from `Stop`, and `StopFailure` for API errors. EV-H9 timings are still unmeasured.
14. **Card timing for critical-path `rm` in auto and bypass:** the terminal prompt denies after two minutes and after three timeouts denies at once. A card for it must close when that happens.
15. **Update the version floor.** Recommend 2.1.332 for M2 (for `PreSkillShellCommand`); write version-gated hooks below it. Record this as a new EV entry.
16. **Cross-session messaging:** no change. The bypass receiver test from the messaging spike is still open.

Added to `docs/evidence/claude-code-setup.md` as EV-H10 (updated), EV-H19, EV-I3 (updated), EV-I4 (updated), EV-I14, EV-I15 and EV-I16.
