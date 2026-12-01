// Stops and removes the background sessions t2-reload.mjs and the K checks started (ids in
// %TEMP%\orchtopus-spike-m2open\started.jsonl), then deletes that scratch folder.
// Interactive and print sessions end with their run. Usage: node cleanup.mjs [--dry-run]
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeExe, paths as m1Paths } from '../m1-claude-code/lib/common.mjs';

const ROOT = process.env.ORCH_M2OPEN_ROOT ?? join(tmpdir(), 'orchtopus-spike-m2open');
const dry = process.argv.includes('--dry-run');
const run = (args) =>
  spawnSync(claudeExe(), args, {
    cwd: m1Paths.repo,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });

const file = join(ROOT, 'started.jsonl');
const started = existsSync(file)
  ? readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
for (const s of started) {
  if (!s.id) continue;
  if (dry) {
    console.log(`would stop and remove ${s.id} (${s.name})`);
    continue;
  }
  const stop = run(['stop', s.id]);
  const rm = run(['rm', s.id]);
  console.log(`${s.id} (${s.name}): stop=${stop.status} rm=${rm.status}`);
}
// K checks (k1 to k11): files a run may leave in the test project, then a status report.
const leftovers = [
  ...['k1-probe.txt', 'K7SETUP.md'].map((f) => join(m1Paths.repo, f)),
  join(m1Paths.repo, '.claude', 'skills', 'k7-skill'),
];
for (const p of leftovers) {
  if (!existsSync(p)) continue;
  if (dry) console.log(`would delete ${p}`);
  else {
    rmSync(p, { recursive: true, force: true });
    console.log(`deleted ${p}`);
  }
}
if (!dry) {
  const agents = run(['agents', '--json', '--all', '--cwd', m1Paths.repo]);
  const ours = (() => {
    try {
      const list = JSON.parse(agents.stdout || '[]');
      const ids = new Set(started.map((s) => s.id).filter(Boolean));
      return list.filter((s) => ids.has(s.id));
    } catch {
      return ['agents --json failed'];
    }
  })();
  console.log(`K sessions left in agents --json: ${ours.length}`);
  const git = spawnSync('git', ['-C', m1Paths.repo, 'status', '--short'], { encoding: 'utf8' });
  console.log(`test project git status: ${git.stdout.trim() || 'clean'}`);
}
if (dry) console.log(`would delete ${ROOT}`);
else {
  rmSync(ROOT, { recursive: true, force: true });
  console.log(`deleted ${ROOT}`);
}
