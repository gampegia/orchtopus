// One `claude -p` run in the test project (--model haiku --effort low, stream-json, --debug-file).
// Prints the plugins from system/init, the tool calls and results, the final text, what the
// settings hook stand-ins logged, what the guard mod logged and the debug lines about mods.
// Refuses to run unless the test project has only local remotes; gh and glab variables are dropped.
//
// Usage: node run.mjs --name <run> [--settings orch|none] [--guard] [--mods a,b] [--marker]
//        [--layers call,check,judge,run] [--mode default|auto] -- "<prompt>"
//   --guard   loads mods/orch-guard with --plugin-dir, first (id orch-guard@inline)
//   --mods    loads stand-in user mods with --plugin-dir, after the guard (--guard-last: before it)
//   --skills-dir-mod <mod>  copies a mod to <repo>/.claude/skills/<mod>/ for this run (id <mod>@skills-dir)
//   --env-plugin-dirs a,b   loads mods through CLAUDE_CODE_PLUGIN_DIRS
//   --marker  sets ORCHTOPUS_GUARD_URL and _TOKEN (the guard turns active); needs standin.mjs
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertLocalRemotes,
  claudeExe,
  ensureDir,
  parseArgs,
  paths,
  readJsonl,
  sessionEnv,
} from './lib.mjs';

const dash = process.argv.indexOf('--');
const args = parseArgs(process.argv.slice(2, dash === -1 ? undefined : dash));
const prompt = dash === -1 ? 'Say hi.' : process.argv.slice(dash + 1).join(' ');
const name = String(args.name ?? 'run');
ensureDir(paths.logs);
assertLocalRemotes();

const debugFile = join(paths.logs, `${name}.debug.log`);
const argv = [
  '-p',
  '--model',
  'haiku',
  '--effort',
  'low',
  '--output-format',
  'stream-json',
  '--verbose',
];
argv.push('--permission-mode', String(args.mode ?? 'default'));
argv.push('--debug-file', debugFile);
if (args.settings !== 'none')
  argv.push('--settings', join(paths.settings, `${String(args.settings ?? 'orch')}.json`));
const guardLast = Boolean(args['guard-last']);
if (args.guard && !guardLast) argv.push('--plugin-dir', join(paths.plugins, 'orch-guard'));
for (const mod of String(args.mods ?? '')
  .split(',')
  .filter(Boolean)) {
  argv.push('--plugin-dir', join(paths.plugins, mod));
}
if (args.guard && guardLast) argv.push('--plugin-dir', join(paths.plugins, 'orch-guard'));
argv.push(prompt);

const env = sessionEnv({ marker: Boolean(args.marker), layers: args.layers });
// --env-plugin-dirs a,b loads mods through CLAUDE_CODE_PLUGIN_DIRS instead of a flag.
if (typeof args['env-plugin-dirs'] === 'string') {
  env.CLAUDE_CODE_PLUGIN_DIRS = args['env-plugin-dirs']
    .split(',')
    .map((m) => join(paths.plugins, m))
    .join(';');
}
// --skills-dir-mod <mod> copies a mod into the test project's .claude/skills/<mod>/ for this run only.
const skillsMod = typeof args['skills-dir-mod'] === 'string' ? args['skills-dir-mod'] : null;
const skillsRoot = join(paths.repo, '.claude', 'skills');
const skillsRootExisted = existsSync(skillsRoot);
if (skillsMod)
  cpSync(join(paths.plugins, skillsMod), join(skillsRoot, skillsMod), { recursive: true });
const started = Date.now();
let res;
try {
  res = spawnSync(claudeExe(), argv, {
    cwd: paths.repo,
    env,
    encoding: 'utf8',
    timeout: Number(args.timeout ?? 300) * 1000,
    windowsHide: true,
  });
} finally {
  if (skillsMod) {
    rmSync(join(skillsRoot, skillsMod), { recursive: true, force: true });
    if (!skillsRootExisted) rmSync(skillsRoot, { recursive: true, force: true });
  }
}
const ms = Date.now() - started;
writeFileSync(join(paths.logs, `${name}.stream.jsonl`), res.stdout ?? '');
writeFileSync(join(paths.logs, `${name}.stderr.txt`), res.stderr ?? '');
writeFileSync(
  join(paths.logs, `${name}.argv.json`),
  JSON.stringify({ argv, marker: Boolean(args.marker), layers: args.layers }, null, 2),
);

let session;
const lines = [];
for (const line of (res.stdout ?? '').split('\n')) {
  if (!line.trim()) continue;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.type === 'system' && msg.subtype === 'init') {
    session = msg.session_id;
    const mine = (msg.plugins ?? []).filter((p) => !String(p.source ?? '').includes('@builtin'));
    lines.push(
      `init: mode=${msg.permissionMode} plugins=${mine.map((p) => p.source ?? p.name).join(', ')}`,
    );
  }
  for (const part of msg.message?.content ?? []) {
    if (part.type === 'tool_use')
      lines.push(`tool_use: ${JSON.stringify(part.input).slice(0, 300)}`);
    if (part.type === 'tool_result') {
      const text = typeof part.content === 'string' ? part.content : JSON.stringify(part.content);
      lines.push(`tool_result${part.is_error ? ' (error)' : ''}: ${text.slice(0, 400)}`);
    }
  }
  if (msg.type === 'result') lines.push(`result: ${String(msg.result ?? '').slice(0, 300)}`);
}
console.log(
  `run ${name}: exit ${String(res.status)} in ${String(ms)} ms, session ${String(session)}`,
);
for (const l of lines) console.log(`  ${l}`);
if (res.stderr?.trim()) console.log(`  stderr: ${res.stderr.trim().slice(0, 400)}`);

const hooks = readJsonl(paths.hookLog).filter((h) => h.session === session);
console.log(
  `  settings hooks: ${hooks.map((h) => `${h.label}/${h.event}${h.decision ? `=${h.decision}` : ''}`).join(', ') || 'none'}`,
);
const guard = readJsonl(paths.guardLog).filter((g) => g.at >= started);
for (const g of guard) {
  const rest = Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'ts' && k !== 'at'));
  console.log(`  guard: ${JSON.stringify(rest).slice(0, 300)}`);
}
try {
  const debug = readFileSync(debugFile, 'utf8').split('\n');
  const pick = debug.filter(
    (l) =>
      !l.includes('@builtin') &&
      !l.includes('plugin.register settled') &&
      /hooks module|prependPlugins|tier (prepend|user)|hook skipped|ORCH_GUARD|user-[a-z-]+ (saw|answered|approves)|dev-mods|bypass/i.test(
        l,
      ),
  );
  for (const l of pick.slice(0, 40)) console.log(`  debug: ${l.slice(0, 300)}`);
} catch {
  console.log('  debug: no debug file');
}
