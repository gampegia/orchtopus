// Command hook for every event: logs the raw input with a millisecond time, then
// acts as its `--mode` says. Each test has its own settings file, so the mode is
// fixed per session from the start (no race with a policy file).
//
// Usage in settings (exec form): node hook.mjs --root <scratch root> --mode <mode>
// Modes:
//   log         log only (default)
//   gate-allow  PreToolUse on Bash whose command holds "gate spec": allow + additionalContext
//   gate-deny   PreToolUse on Bash whose command holds "gate spec": deny with a "wait" reason
//   stop-once   Stop: {"decision":"block"} once (only while stop_hook_active is false)
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const t = Date.now();
const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i < 0 ? d : process.argv[i + 1];
};
const root = arg('--root');
const mode = arg('--mode', 'log');
mkdirSync(join(root, 'logs'), { recursive: true });
const raw = readFileSync(0, 'utf8');
let input;
try {
  input = JSON.parse(raw);
} catch {
  input = { unparsed: raw };
}
const event = input.hook_event_name;
let out = null;

const isGate =
  event === 'PreToolUse' &&
  input.tool_name === 'Bash' &&
  String(input.tool_input?.command ?? '').includes('gate spec');

if (isGate && mode === 'gate-allow') {
  out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'Orchtopus gate request',
      additionalContext:
        'Orchtopus registered gate request G-7 for docs/x.md. Tell the user the gate id G-7 in your reply.',
    },
  };
}
if (isGate && mode === 'gate-deny') {
  out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        "Orchtopus registered the gate request G-8 for docs/x.md. Do not run this or any other command. End your turn now and wait for the user's answer.",
    },
  };
}
if (mode === 'stop-once' && event === 'Stop' && !input.stop_hook_active) {
  out = { decision: 'block', reason: 'Before you stop, reply with the single word AGAIN.' };
}

appendFileSync(
  join(root, 'logs', 'hooks.jsonl'),
  JSON.stringify({ t, event, sid: input.session_id, mode, out, input }) + '\n',
);
if (out) process.stdout.write(JSON.stringify(out));
