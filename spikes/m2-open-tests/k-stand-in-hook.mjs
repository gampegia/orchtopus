// Settings hook stand-in for the K checks. One script, four modes (exec form in --settings):
//   node k-stand-in-hook.mjs <mode> --dir <dir> --label <label> [options]
//
//   log     append the event to <dir>\events.jsonl (tool_use_id, tool, command, mode), exit 0, no output
//   wait    log, write <dir>\pid-<pid>, append `ALIVE <ms> <pid> <event>` to <dir>\alive.log every second
//           for --ms (default 120000), then exit 0 with no output (no decision)
//   answer  log, wait --delay ms (default 0), then print a decision:
//             --answer-file <file>   the file's JSON, verbatim
//             --ask-choose <n|label> for AskUserQuestion: allow with updatedInput.answers (first question,
//                                    option n (1-based) or label), shaped for the hook's own event
//   record  log, write the raw stdin bytes to <dir>\raw\<seq>-<event>-<tool>.bin, exit 0, no output
//
// `--only-tool <name>` limits wait/answer to one tool name (others are only logged).
// The raw stdin is never altered; BOM and CRLF are noted in events.jsonl (`bom`, `crlf`).
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const mode = argv[0];
const opt = {};
for (let i = 1; i < argv.length; i++) {
  if (argv[i].startsWith('--'))
    opt[argv[i].slice(2)] =
      argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const dir = String(opt.dir);
mkdirSync(dir, { recursive: true });

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const raw = Buffer.concat(chunks);
const bom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
const decoded = raw.toString('utf8');
const text = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
const input = (() => {
  try {
    return JSON.parse(text);
  } catch {
    return { parseError: true };
  }
})();
const event = input.hook_event_name ?? 'unknown';
const tool = input.tool_name ?? '';

const record = {
  at: Date.now(),
  label: opt.label,
  mode,
  pid: process.pid,
  event,
  session: input.session_id,
  tool,
  tool_use_id: input.tool_use_id,
  command: input.tool_input?.command,
  permission_mode: input.permission_mode,
  bytes: raw.length,
  bom,
  crlf: raw.includes(Buffer.from('\r\n')),
};
appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(record)}\n`);

const only = opt['only-tool'];
const active = !only || only === tool;

if (mode === 'record') {
  const rawDir = join(dir, 'raw');
  mkdirSync(rawDir, { recursive: true });
  const seq = String(readdirSync(rawDir).length + 1).padStart(3, '0');
  writeFileSync(join(rawDir, `${seq}-${event}-${tool || 'none'}.bin`), raw);
} else if (mode === 'wait' && active) {
  const ms = Number(opt.ms ?? 120_000);
  writeFileSync(
    join(dir, `pid-${process.pid}`),
    `${JSON.stringify({ at: Date.now(), event, label: opt.label })}\n`,
  );
  const end = Date.now() + ms;
  while (Date.now() < end) {
    appendFileSync(join(dir, 'alive.log'), `ALIVE ${Date.now()} ${process.pid} ${event}\n`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  appendFileSync(join(dir, 'alive.log'), `END ${Date.now()} ${process.pid} ${event}\n`);
} else if (mode === 'answer' && active) {
  const delay = Number(opt.delay ?? 0);
  if (delay) await new Promise((r) => setTimeout(r, delay));
  let out;
  if (opt['answer-file']) {
    out = JSON.parse(readFileSync(String(opt['answer-file']), 'utf8'));
  } else if (opt['ask-choose'] !== undefined && tool === 'AskUserQuestion') {
    const questions = input.tool_input?.questions ?? [];
    const q = questions[0];
    const want = String(opt['ask-choose']);
    const idx = /^\d+$/.test(want)
      ? Number(want) - 1
      : q.options.findIndex((o) => o.label === want);
    const label = q.options[Math.max(0, idx)]?.label;
    const updatedInput = { ...input.tool_input, answers: { [q.question]: label } };
    out =
      event === 'PermissionRequest'
        ? {
            hookSpecificOutput: {
              hookEventName: 'PermissionRequest',
              decision: { behavior: 'allow', updatedInput },
            },
          }
        : {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              updatedInput,
            },
          };
  }
  appendFileSync(
    join(dir, 'events.jsonl'),
    `${JSON.stringify({ at: Date.now(), label: opt.label, pid: process.pid, event, answered: out ?? null })}\n`,
  );
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
}
