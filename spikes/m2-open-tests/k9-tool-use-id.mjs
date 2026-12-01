// K9: does the mod's tool.call event carry the same tool_use_id as the PreToolUse hook?
// The probe mod (task `tooluse`) logs e.tool_use_id; the stand-in `log` mode on PreToolUse logs the hook's.
// Three Bash calls in one `-p` session, and one in a `--bg` session. Pass: equal for every call.
// Usage: node k9-tool-use-id.mjs [--only print|bg]
import { join } from 'node:path';
import {
  appendJsonl,
  kdir,
  parseArgs,
  probeSession,
  readLines,
  readdirSync,
  readFileSync,
  rmSync,
  sleep,
  standInHook,
  startBg,
  until,
  writeSettings,
  installProbeMod,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const out = {};

const hooks = (dir, label) => ({
  hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [standInHook('log', dir, label)] }] },
});

if (a.only !== 'bg') {
  const dir = join(kdir('k9'), 'print');
  rmSync(dir, { recursive: true, force: true });
  kdir('k9/print');
  const res = await probeSession({
    name: 'print',
    dir,
    env: { ORCH_K_TASKS: 'tooluse' },
    settings: hooks(dir, 'k9-print'),
    prompt:
      'Run these three shell commands with the Bash tool, one separate Bash call each, in this order, and do not change them: echo K_PROBE_9A, then echo K_PROBE_9B, then echo K_PROBE_9C. Reply DONE.',
  });
  const hookEvents = readLines(join(dir, 'events.jsonl')).filter((e) => e.event === 'PreToolUse');
  out.print = {
    status: res.status,
    mod: res.records.map((r) => ({ command: r.command, id: r.tool_use_id })),
    hook: hookEvents.map((e) => ({ command: e.command, id: e.tool_use_id })),
  };
  out.print.equal =
    out.print.mod.length > 0 &&
    out.print.mod.every((m) =>
      out.print.hook.some((h) => h.command === m.command && h.id === m.id),
    );
}

if (a.only !== 'print') {
  const dir = join(kdir('k9'), 'bg');
  rmSync(dir, { recursive: true, force: true });
  kdir('k9/bg');
  const mod = installProbeMod();
  const settings = writeSettings(join(dir, 'settings.json'), {
    ...hooks(dir, 'k9-bg'),
    env: { ORCH_K_RUN: '1', ORCH_K_DIR: dir, ORCH_K_TASKS: 'tooluse' },
  });
  const s = startBg({
    name: 'k9-bg',
    args: [
      '--permission-mode',
      'default',
      '--settings',
      settings,
      '--debug-file',
      join(dir, 'debug.log'),
      '--plugin-dir',
      mod,
    ],
    prompt:
      'Run exactly this shell command with the Bash tool once, then reply DONE. Do not change it: echo K_PROBE_9BG',
  });
  out.bg = { id: s.id, started: s.out.slice(0, 160) };
  await until(
    () =>
      readdirSync(dir).some((f) => /^probe-\d+\.json$/.test(f)) &&
      readLines(join(dir, 'events.jsonl')).some((e) => e.event === 'PreToolUse'),
    120_000,
    500,
  );
  await sleep(1500);
  const probe = readdirSync(dir)
    .filter((f) => /^probe-\d+\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  const hookEvents = readLines(join(dir, 'events.jsonl')).filter((e) => e.event === 'PreToolUse');
  out.bg.mod = probe.map((r) => ({ command: r.command, id: r.tool_use_id }));
  out.bg.hook = hookEvents.map((e) => ({ command: e.command, id: e.tool_use_id }));
  out.bg.equal =
    out.bg.mod.length > 0 &&
    out.bg.mod.every((m) => out.bg.hook.some((h) => h.command === m.command && h.id === m.id));
}
appendJsonl(join(kdir('k9'), 'results.jsonl'), out);
console.log(JSON.stringify(out, null, 2));
