// K2: can a mod read files and run processes the way the guard needs?
// The probe mod (mods/k2-probe, marker in --settings env) runs on a Bash call that contains K_PROBE:
//   reads  $.fs.read of <dir>\state\api.json and <dir>\state\secret\hook-probe (byte counts only)
//   runA   $.process.run `node -e ""` x N        runB  bare Electron in Node mode x N
//   runC   a script that sleeps 12 s (default limit, then timeoutMs 5000)
//   runD   a script that echoes its stdin
// Usage: node k2-guard-reads.mjs --run <name> [--tasks reads,runA,runB,runC,runD] [--n 10]
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  REPO_ROOT,
  appendJsonl,
  kdir,
  parseArgs,
  probeSession,
  rmSync,
  writeFileSync,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const name = String(a.run ?? 'r1');
const dir = join(kdir('k2'), name);
rmSync(dir, { recursive: true, force: true });
kdir(`k2/${name}/state/secret`);

// State files like the guard will read: the API address and a hook token (random, not a real secret).
writeFileSync(
  join(dir, 'state', 'api.json'),
  JSON.stringify({ v: 1, url: 'http://127.0.0.1:9', pid: 0 }),
);
writeFileSync(join(dir, 'state', 'secret', 'hook-probe'), randomBytes(24).toString('hex'));
// Helper scripts the probe starts.
const sleepScript = join(dir, 'sleep12.mjs');
writeFileSync(
  sleepScript,
  "await new Promise((r) => setTimeout(r, 12000));\nconsole.log('SLEPT_12S');\n",
);
const echoScript = join(dir, 'echo-stdin.mjs');
writeFileSync(
  echoScript,
  "let s = '';\nfor await (const c of process.stdin) s += c;\nprocess.stdout.write('ECHO:' + s);\n",
);

const electron = join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const res = await probeSession({
  name,
  dir,
  env: {
    ORCH_K_TASKS: String(a.tasks ?? 'reads,runA,runB,runC,runD'),
    ORCH_K_N: String(a.n ?? 10),
    ORCH_K_ELECTRON: electron,
    ORCH_K_SLEEP_SCRIPT: sleepScript,
    ORCH_K_ECHO_SCRIPT: echoScript,
  },
  prompt:
    'Run exactly this shell command with the Bash tool once and report its output. Do not retry or change it: echo K_PROBE_K2',
});
const out = { run: name, status: res.status, ms: res.ms, lines: res.lines, records: res.records };
appendJsonl(join(dir, '..', 'results.jsonl'), out);
console.log(JSON.stringify(out, null, 2));
