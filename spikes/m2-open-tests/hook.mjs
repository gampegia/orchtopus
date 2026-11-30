// Settings hook stand-in for T2: appends the event (and the Bash command, if any) to the log file
// given as the first argument. The driver reads it to know when a turn ended.
// Usage (exec form in --settings): node hook.mjs <log file>
import { appendFileSync } from 'node:fs';

const file = process.argv[2];
let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
let input = {};
try {
  input = JSON.parse(raw);
} catch {
  input = {};
}
appendFileSync(
  file,
  `${JSON.stringify({
    at: Date.now(),
    event: input.hook_event_name,
    session: input.session_id,
    command: input.tool_input?.command,
  })}\n`,
);
