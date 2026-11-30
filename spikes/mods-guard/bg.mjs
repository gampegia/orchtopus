// Starts one `claude --bg` session in the test project and records it in <scratch>\logs\started.jsonl,
// so cleanup.mjs stops and removes only sessions this harness started.
//
// Usage: node bg.mjs --name <run> [--settings orch] [--mode auto] [--guard] [--mods a,b] [--marker]
//          [--layers call,check] [--flags allow-dangerously-skip-permissions] -- "<prompt>"
// Always: --model haiku --effort low, --debug-file <scratch>\logs\<run>.debug.log.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  appendJsonl,
  assertLocalRemotes,
  claudeExe,
  ensureDir,
  parseArgs,
  paths,
  scrub,
  sessionEnv,
} from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
const name = String(a.name ?? 'bg');
ensureDir(paths.logs);
assertLocalRemotes();
// --bg manages the session id itself (it ignores --session-id); bg.mjs reads it from `claude agents --json`.
const argv = ['--bg', '--model', 'haiku', '--effort', 'low', '--name', name];
if (a.mode) argv.push('--permission-mode', String(a.mode));
if (a.settings !== 'none')
  argv.push('--settings', join(paths.settings, `${String(a.settings ?? 'orch')}.json`));
argv.push('--debug-file', join(paths.logs, `${name}.debug.log`));
if (a.guard) argv.push('--plugin-dir', join(paths.plugins, 'orch-guard'));
for (const mod of String(a.mods ?? '')
  .split(',')
  .filter(Boolean))
  argv.push('--plugin-dir', join(paths.plugins, mod));
if (typeof a.flags === 'string')
  argv.push(
    ...a.flags
      .split(',')
      .filter(Boolean)
      .map((f) => `--${f}`),
  );
const prompt = (a['--'] ?? []).join(' ');
if (prompt) argv.push(prompt);

const res = spawnSync(claudeExe(), argv, {
  cwd: paths.repo,
  env: sessionEnv({ marker: Boolean(a.marker), layers: a.layers }),
  encoding: 'utf8',
  timeout: 120_000,
  windowsHide: true,
});
const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
const id = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(out)?.[1];
const list = spawnSync(claudeExe(), ['agents', '--json', '--all', '--cwd', paths.repo], {
  cwd: paths.repo,
  encoding: 'utf8',
  windowsHide: true,
});
let sessionId;
try {
  sessionId = JSON.parse(list.stdout).find((s) => s.id === id)?.sessionId;
} catch {
  sessionId = undefined;
}
appendJsonl(paths.started, {
  name,
  id,
  sessionId,
  status: res.status,
  argv: argv.map(scrub),
  out: scrub(out),
});
console.log(scrub(out.trim()));
console.log(JSON.stringify({ name, id, sessionId, status: res.status }));
