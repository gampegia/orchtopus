// Stops and removes the background sessions this harness started (ids in <scratch>\logs\started.jsonl,
// cwd in the test project), and deletes ~/.claude/dev-mods/<session id>/ for exactly those sessions.
// Usage: node cleanup.mjs [--dry-run]
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeExe, parseArgs, paths, readJsonl } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
const run = (args) =>
  spawnSync(claudeExe(), args, {
    cwd: paths.repo,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
const started = readJsonl(paths.started);
const list = JSON.parse(run(['agents', '--json', '--all', '--cwd', paths.repo]).stdout || '[]');
const norm = (p) =>
  String(p ?? '')
    .toLowerCase()
    .replaceAll('/', '\\');
for (const s of started) {
  // A refused start (for example bypass without the disclaimer) has no session.
  if (!s.sessionId) continue;
  const live = list.find((l) => l.sessionId === s.sessionId);
  if (live && norm(live.cwd).startsWith(norm(paths.repo))) {
    if (a['dry-run']) console.log(`would stop and remove ${live.id} (${s.name}, ${live.state})`);
    else {
      const stop = run(['stop', live.id]);
      const rm = run(['rm', live.id]);
      console.log(`${live.id} (${s.name}): stop=${stop.status} rm=${rm.status}`);
    }
  }
  const devMods = join(homedir(), '.claude', 'dev-mods', s.sessionId);
  if (existsSync(devMods)) {
    if (a['dry-run']) console.log(`would delete ~/.claude/dev-mods/${s.sessionId}/`);
    else {
      rmSync(devMods, { recursive: true, force: true });
      console.log(`deleted ~/.claude/dev-mods/${s.sessionId}/`);
    }
  }
}
// The background service keeps the ORCHTOPUS_GUARD_* variables of any run that started it. It is
// not restarted here: it is shared with every other background session on this machine, and a
// restart would stop them. The variables hold only a scratch token for the stopped stand-in.
console.log('background service not restarted (shared with other sessions); see README');
