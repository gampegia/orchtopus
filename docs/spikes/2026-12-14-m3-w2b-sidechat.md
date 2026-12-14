# Spike: side chat mechanics (M3 wave 2)

Date: 2026-12-14. Claude Code 2.1.332 on Windows 11, `--model haiku --effort low` throughout.
Harness: `spikes/m3-w2b-sidechat/` (see its README), test repo `%TEMP%\orchtopus-spike-w2b\acme-web`.
Goal: observed facts for the side chat of spec section 5.6, a second conversation that knows a running session's history, cannot act and leaves the session untouched.

Method:
- Originals were started as `claude -p --session-id <new uuid>` with `--output-format stream-json --verbose`, so every run's `system:init` and `result` events could be read from stdout.
- "Side chat flags" below means `--tools "" --strict-mcp-config`.
- "Transcript unchanged" means only that the session's transcript file kept its size and modified time; no transcript was read.
- Session ids are written as `<session>`. Raw logs stay in `%TEMP%\orchtopus-spike-w2b\logs\`.
- Every session this spike started was a `-p` run that ended on its own; no `--bg` session was created (S6). `claude agents --json --all --cwd <acme-web>` was empty at the end.

## Summary

| Test | Outcome |
|---|---|
| S0 Flags | pass: all flags exist with the spellings below; new relevant flags `--safe-mode`, `--restricted`, `--permission-prompts` |
| S1 Fork of an idle session | pass: fork knew the fact, `init.tools: []`, `mcp_servers: []`, new session id, original transcript unchanged, original resumes clean without the side question |
| S2 Fork mid-turn | pass: fork answered in 9 s while the original's tool call ran; original finished normally (`DONE`, `result: success`); fork reports the running command as "unknown / interrupted" |
| S3 Streaming | pass: event order recorded; first text token 8.0 s after spawn, `init` at 4.2 s |
| S4 Follow-up in the side chat | pass: resuming the fork by its id keeps the side history, same id, still `tools: []`; original transcript unchanged |
| S5 `--no-session-persistence` | pass: no transcript file for the fork's id, `agents --json` shows it only while it runs, resuming its id fails with `No conversation found` |
| S6 `--bg` original | not executed: `claude --bg` refuses an untrusted folder; trusting it means accepting the trust prompt, which writes user config |
| S7 Cost | recorded: first side question on a fresh 1-turn session wrote about 21.7k tokens to cache and read 0.9k; a follow-up read 22.5k from cache |
| S1b `--safe-mode` (extra) | pass: no hook events in the fork's stream, `tools: []`, fact known, original transcript unchanged |

## S0. Flags (from `claude --help`, 2.1.332)

Exact spelling and description, wrapped lines joined:

| Flag | Help text |
|---|---|
| `-r, --resume [value]` | Resume a conversation by session ID or name, or pick from a list (optionally with a search term) |
| `-c, --continue` | Continue the most recent conversation in the current directory |
| `--fork-session` | When resuming, create a new session ID instead of reusing the original (use with --resume or --continue) |
| `--session-id <uuid>` | Use a specific session ID for the conversation (must be a valid UUID) |
| `--tools <tools...>` | Built-in tools to make available: "" for none, "default" for the default set, or tool names (e.g. "Bash,Edit,Read") |
| `--allowedTools, --allowed-tools <tools...>` | Comma or space-separated list of tool names to allow (e.g. "Bash(git *) Edit") |
| `--disallowedTools, --disallowed-tools <tools...>` | Comma or space-separated list of tool names to deny (e.g. "Bash(git *) Edit") |
| `--strict-mcp-config` | Only use MCP servers from --mcp-config, ignoring all other MCP configurations |
| `--mcp-config <configs...>` | Load MCP servers from JSON files or strings (space-separated) |
| `--permission-mode <mode>` | Permission mode to use for the session (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan") |
| `-p, --print` | Print response and exit (useful for pipes). Note: The workspace trust dialog is skipped when Claude is run in non-interactive mode (via -p, or when stdout is not a TTY, e.g. piped or redirected output). Only use this in directories you trust. Settings files that fail validation are silently ignored in this mode (no error dialog is shown). |
| `--output-format <format>` | Output format (only works with --print): "text" (default), "json" (single result), or "stream-json" (realtime streaming) |
| `--input-format <format>` | Input format (only works with --print): "text" (default), or "stream-json" (realtime streaming input) |
| `--include-partial-messages` | Include partial message chunks as they arrive (only works with --print and --output-format=stream-json) |
| `--no-session-persistence` | Don't save sessions to disk; they can't be resumed (only works with --print) |
| `--bg, --background` | Start the session in the background and return immediately. Prints the id that `claude attach`, `logs`, `stop` and `rm` take; `claude agents` lists them. With --resume <session-id>, continues that session in the background under the same ID, or starts a copy and says so when the session is already running |
| `--system-prompt <prompt>` | System prompt to use for the session |
| `--append-system-prompt <prompt>` | Add text to the end of the default system prompt |

Other flags that matter for the side chat:

- `--system-prompt-snapshot <on|off>`: on by default; the prompt is recorded on the conversation's first request and resent as-is on every later request and resume, "even when a later launch passes different text", until compaction. Consequence: an `--append-system-prompt` given only to the fork is probably ignored on a resumed conversation (not tested); put side chat instructions into the question text instead.
- `--safe-mode`: starts with CLAUDE.md, skills, installed plugins, hooks, MCP servers, custom commands and agents and more disabled; auth, model selection and built-in tools work normally. See S1b.
- `--restricted`: removes the code-running built-in tools and WebFetch unless `--tools` names them, ignores user, project and local settings files, refuses `bypassPermissions`; "add --strict-mcp-config to skip MCP servers too".
- `--permission-prompts <host|none>`: with `--print`, `none` denies anything that would prompt.
- `--include-hook-events`: all hook lifecycle events in the stream (stream-json only). Even without it, the fork's stream carried `system:hook_started` / `hook_response` events (S3).
- `--bare` is not usable for the side chat: auth is "strictly ANTHROPIC_API_KEY or apiKeyHelper", OAuth is never read, and Orchtopus runs on the subscription.
- `claude agents --help`: `--json` "Print active sessions (interactive and background) as a JSON array"; `--all` "With --json: also include completed background sessions"; `--cwd <path>`; `--strict-mcp-config` and `--mcp-config` exist here too, for dispatched sessions.

## S1. Fork of an idle session

Ran (`s1-fork-idle.mjs`):

1. `claude -p --output-format stream-json --verbose --model haiku --effort low --session-id <session> "Remember this: the secret word is lagoon. Reply with only OK."` → `OK`.
2. `claude -p --output-format stream-json --verbose --include-partial-messages --model haiku --effort low --tools "" --strict-mcp-config --resume <session> --fork-session "<side question: secret word, then list your tools or NONE>"`.
3. `claude -p … --tools "" --strict-mcp-config --resume <session> "List every message I sent … verbatim and numbered."` (no fork).

Observed:

- Fork answer: the secret word is lagoon; callable tools NONE. The answer also said the Claude Docs connector tools "were disconnected" and that deferred tools "need loading through ToolSearch": the history carries the original's tool context, and the model notices the difference. It could not call anything.
- Fork `init`: `tools: []`, `mcp_servers: []`, `permissionMode: "default"`, new `session_id` (differs from the original). The original's own `init` had 36 tools including 8 `mcp__claude_ai_Claude_Docs__*` tools and 3 claude.ai MCP servers (1 connected, 2 `needs-auth`). This closes the open recheck in `docs/progress.md` and M1 Q15: `--tools "" --strict-mcp-config` empties both lists.
- Original transcript: size and mtime identical before and after the fork (one file of about 341 KB after one tiny turn).
- Resume check: same session id, listed exactly two user messages (the fact and the check itself), not the side question. Transcript grew only through this check turn.

Pass.

## S2. Fork while the original is mid-turn

Ran (`s2-fork-midturn.mjs`): original `-p … --allowedTools "Bash(node *)" --session-id <session> "The project codename is heron. Run exactly this shell command once, wait for it, then reply with only DONE: node -e \"setTimeout(…, 40000)\""`. When the original's stream showed the `assistant` event with the Bash `tool_use` (5.7 s after spawn), the script waited 4 s and ran the S1 fork command with a question about the codename and the status of the last shell command.

Observed:

- The fork was accepted (no refusal), answered in 9.1 s with a new session id and `tools: []`, and ended while the original was still running.
- Fork answer: codename heron; last command "unknown … interrupted before a result came back". History is complete up to the pending tool call; the model reads the missing result as an interruption (same as M1 Q15).
- Original: finished normally after 52 s, `result: success`, answer `DONE`, `num_turns: 2`. Its event order: `system:hook_started x4, system:hook_response x4, system:init, assistant, rate_limit_event, system:task_started, system:commands_changed, tool_progress, system:task_notification, user, assistant, result:success`. No extra user message and no second tool call appeared.
- Original transcript changed during the run, as expected from its own turn; size and mtime cannot separate the fork's effect here. The evidence for "untouched" is the original's stream and result above.

Pass. Partial history: yes, by design (up to the running tool call).

## S3. Streaming

From the S1 fork run (`--output-format stream-json --verbose --include-partial-messages`), event types in order, repeats folded:

```
system:hook_started x3, system:hook_response x2, system:hook_progress, system:hook_response,
system:init, system:status,
stream_event:message_start,
stream_event:content_block_start/thinking, system:thinking_tokens,
stream_event:content_block_delta/thinking_delta, system:thinking_tokens,
stream_event:content_block_delta/thinking_delta x2, system:thinking_tokens,
stream_event:content_block_delta/signature_delta,
assistant, stream_event:content_block_stop,
stream_event:content_block_start/text, stream_event:content_block_delta/text_delta x21,
assistant, stream_event:content_block_stop,
stream_event:message_delta, stream_event:message_stop,
rate_limit_event, result:success
```

- Times from spawn: `system:init` 4.2 s, first `text_delta` 8.0 s, process exit 12.6 s (`result.duration_ms` 7.3 s).
- The first seconds go to start-up and the user's own SessionStart hooks (they run in the fork; Orchtopus's hooks do not, since the fork gets no `--settings`).
- A thinking block streams before the text even at `--effort low` (534 of 654 output tokens were thinking).
- The S2 fork, without partial messages, emitted `system:hook_started x3, system:hook_response x3, system:init, assistant, rate_limit_event, system:commands_changed, result:success`.

Pass.

## S4. A second question in the same side chat

Ran: `claude -p … --tools "" --strict-mcp-config --resume <fork session> "Follow-up: quote my previous side question word for word, then say whether you can call any tool now (yes or no)."` (no `--fork-session`).

Observed: the answer quoted the S1 side question word for word and said `No`. Same session id as the fork, `init.tools: []`. Fork transcript grew (308 KB → 321 KB); original transcript size and mtime unchanged.

Pass. The side chat is a normal session after its first turn: resume it by the fork's id.

## S5. `--no-session-persistence` on the fork

Ran: the S1 fork command with `--no-session-persistence` added; `claude agents --json --all --cwd <acme-web>` before, every 1.5 s during, and after; then `claude -p --resume <that fork's id> "Reply OK."`.

Observed:

- Answer `lagoon`, `tools: []`, a new session id in `init`.
- No transcript file with that id exists afterwards.
- `agents --json`: empty before; two polls during the run showed one entry `kind: "interactive"`, `status: "busy"` (the fork); empty after.
- Resume attempt: exit 1, `result` subtype `error_during_execution`, stderr `No conversation found with session ID: <session>`.

Pass. Trade-off: a non-persisted fork cannot take a follow-up (S4) by resume. A multi-turn side chat either persists its fork, or forks the original afresh per question and passes the earlier side Q&A in the prompt.

## S6. Background session as the original

Ran: `claude --bg --settings '{"worktree":{"bgIsolation":"none"}}' --model haiku --effort low "<fact>"` in `acme-web`.

Observed: exit 1, `Workspace not trusted. Run claude in <acme-web> once and accept the trust prompt, then retry.` No session was created (`agents --json` stayed empty).

Not executed: making `--bg` work here needs the trust prompt to be accepted, which writes the user's Claude Code config, and the other spike's already trusted repo was off limits. M1 (Q4, Q15) already showed that `claude --resume <uuid>` of a running background session is refused with a hint to add `--fork-session`; the fork itself against a `--bg` original remains unobserved in this version. Note for the product: `-p` skips the trust dialog (help text), `--bg` does not.

## S7. Cost of a fork

Numbers from the `result` event, `usage` field (Haiku 5.5):

| Run | `input_tokens` | `cache_creation_input_tokens` | `cache_read_input_tokens` | `output_tokens` | `total_cost_usd` |
|---|---|---|---|---|---|
| Original turn 1 (full tools) | 2 | 21,536 | 17,322 | 100 | 0.0045 |
| S1 fork, first side question | 2 | 21,672 | 855 | 654 | 0.0092 |
| S2 fork, first side question | 2 | 19,103 | 3,650 | (not kept) | 0.0039 |
| S4 follow-up in the fork | (not kept) | 715 | 22,527 | (not kept) | 0.0097 |
| S1b `--safe-mode` fork, after other side chat runs | 2 | 388 | 22,526 | (not kept) | 0.0088 |

Reading:

- The first side question does not reuse the original's prompt cache: the tool list differs, so the whole prefix (system prompt plus history) is written to cache again (about 21.7k tokens for a 1-turn session). The fork's cost therefore scales with the full history length of the original, once per new side chat.
- Follow-ups in the same side chat, and other side chat forks with the same flags within the cache lifetime (the writes were `ephemeral_1h_input_tokens`), read the prefix from cache.
- The cache writes are 1-hour writes, which cost more per token than 5-minute writes.
- On a long session (for example 150k tokens of history) the first side question would write about 150k tokens to cache at the side chat's model. This is an estimate from the linear relation above, not measured.

## S1b (extra). `--safe-mode` on the fork

Ran: the S1 fork command plus `--safe-mode --no-session-persistence`.

Observed: answer `lagoon`, `tools: []`, `mcp_servers: []`, stream `system:init, assistant, rate_limit_event, result:success` with no hook events; original transcript unchanged. `init.plugins` still listed 7 plugin names and 20 skills (listing only; whether they can act is moot without tools).

Pass. `--safe-mode` keeps the user's own hooks out of the side chat, which shortens start-up and keeps the user's hook side effects (loggers, notifiers) from firing for a chat that is not real work. Subscription auth worked.

## For the side chat design

1. Command: `claude -p --resume <session> --fork-session --tools "" --strict-mcp-config --model <m> --output-format stream-json --verbose --include-partial-messages "<question>"`; consider `--safe-mode` as well. Both lists in `init` come back empty; check `init.tools` and refuse to show the chat if it is not empty.
2. The original is untouched in both the idle and the mid-turn case; the fork sees history up to a running tool call and calls it "interrupted", so tell it in the question that the last tool call may still be running.
3. Follow-ups: keep the fork's id from `init` and resume it without `--fork-session` (persisted); `--no-session-persistence` leaves nothing behind but allows no follow-up.
4. Cost: each new side chat pays a full cache write of the session's history; follow-ups are cheap. Reuse one side chat per session rather than forking per question.
5. Render from `stream_event` `text_delta`; expect a thinking block first and about 4 s of start-up before `init`.
6. Open: fork of a `--bg` original (needs a trusted test folder), and whether `--append-system-prompt` on a fork is ignored because of the system prompt snapshot.
