// Command hook for every event. Logs the raw input with a millisecond time,
// then acts as `policy.json[<event>]` says (read on every call).
//
// Usage in settings (exec form): node hook.mjs --root <scratch root>
//
// Policy keys: "<event>" or "<event>@<short session id>" (wins).
// Policy modes: log (default); stop-once (Stop: exit 2 with `reason` unless
// stop_hook_active is set).
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const t = Date.now();
const i = process.argv.indexOf('--root');
const root = process.argv[i + 1];
const logs = join(root, 'logs');
mkdirSync(logs, { recursive: true });
const raw = readFileSync(0, 'utf8');
let input;
try {
  input = JSON.parse(raw);
} catch {
  input = { unparsed: raw };
}
const event = input.hook_event_name;
let policy = { mode: 'log' };
try {
  // "<event>@<short id>" applies to one session only, so scenarios can run in parallel.
  const all = JSON.parse(readFileSync(join(root, 'config', 'policy.json'), 'utf8'));
  policy = all[`${event}@${String(input.session_id).slice(0, 8)}`] ?? all[event] ?? policy;
} catch {
  // no policy file: log only
}
appendFileSync(
  join(logs, 'hooks.jsonl'),
  JSON.stringify({ t, src: 'hook', event, sid: input.session_id, mode: policy.mode, input }) + '\n',
);

if (policy.mode === 'stop-once' && event === 'Stop' && !input.stop_hook_active) {
  process.stderr.write(policy.reason ?? 'Before you stop, reply with the single word AGAIN.');
  process.exitCode = 2;
}
