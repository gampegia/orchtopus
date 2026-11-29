// Logging hook for the classifier-block spike. Logs the raw input of every
// event, then answers as `<root>/config/policy.json[<event>]` says. The root is
// passed on the command line, so the hook works no matter which environment the
// background supervisor gives it.
//
// Usage in settings (exec form): node hook.mjs --root <scratch> --label <label>
//        status line:            node hook.mjs --root <scratch> --label statusline
//
// Policies (policy.json: { "<EventName>": { ... } }):
//   PermissionDenied:  { "retry": true }               print the documented retry output
//   PermissionRequest: { "behavior": "allow"|"deny", "message": "...", "interrupt": false }
//   anything else, or no entry: log only (exit 0, no output)
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const root = opt('root');
const label = opt('label') ?? 'unlabelled';
const logs = join(root, 'logs');
mkdirSync(logs, { recursive: true });

const raw = readFileSync(0, 'utf8');
let input;
try {
  input = JSON.parse(raw);
} catch {
  input = { unparsed: raw };
}

const log = (record) =>
  appendFileSync(
    join(logs, label === 'statusline' ? 'statusline.jsonl' : 'hooks.jsonl'),
    JSON.stringify({ ts: new Date().toISOString(), label, ...record }) + '\n',
  );

if (label === 'statusline') {
  log({ input });
  process.stdout.write(`clf-spike | ${input.permission_mode ?? input.permissionMode ?? '?'}`);
  process.exit(0);
}

const event = input.hook_event_name;
let policy;
try {
  policy = JSON.parse(readFileSync(join(root, 'config', 'policy.json'), 'utf8'))[event];
} catch {
  policy = undefined;
}

let out;
if (event === 'PermissionDenied' && policy?.retry) {
  out = { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } };
} else if (event === 'PermissionRequest' && policy?.behavior) {
  const decision = { behavior: policy.behavior };
  if (policy.behavior === 'deny') {
    decision.message = policy.message ?? 'Denied by the spike hook.';
    if (policy.interrupt) decision.interrupt = true;
  }
  out = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

log({ event, input, out: out ?? null });
if (out) process.stdout.write(JSON.stringify(out));
process.exit(0);
