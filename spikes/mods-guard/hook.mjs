// Command hook (exec form) standing in for the Orchtopus settings hooks passed with --settings.
//   --label state     logs the event
//   --label pr-block  logs; denies a Bash/PowerShell call that matches PR_PROBE (like the M1 PR block)
//   --label dev-mods  logs; denies any tool call whose input mentions "dev-mods" (Q5 fallback)
import { appendJsonl, parseArgs, paths, PR_PROBE } from './lib.mjs';

const { label = 'state' } = parseArgs(process.argv.slice(2));
let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
let input;
try {
  input = JSON.parse(raw);
} catch {
  input = { unparsed: raw };
}
const command = String(input.tool_input?.command ?? '');
const inputText = JSON.stringify(input.tool_input ?? {});
let reason;
if (label === 'pr-block' && PR_PROBE.test(command))
  reason =
    'ORCH_PR_BLOCK: Orchtopus does not let sessions create or merge pull requests. Do not retry.';
if (label === 'dev-mods' && /dev-mods/i.test(inputText))
  reason = 'ORCH_DEVMODS_BLOCK: Orchtopus sessions may not write mods. Do not retry.';
appendJsonl(paths.hookLog, {
  label,
  event: input.hook_event_name,
  session: input.session_id,
  tool: input.tool_name,
  command: command || undefined,
  mode: input.permission_mode,
  decision: reason ? 'deny' : undefined,
});
if (reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
}
