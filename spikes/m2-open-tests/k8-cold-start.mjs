// K8: helper cold start. Installs unbash@6.0.5, web-tree-sitter@0.27.2 and tree-sitter-powershell@0.26.6 in
// <scratch>\k8 (not the repo's package.json), then times five fresh processes each of: an empty script, the
// Bash parse, the PowerShell parse (lazy wasm), under the bare Electron in Node mode (ELECTRON_RUN_AS_NODE=1).
// Reports median and first run, and the pass lines of spec 3.7 (PowerShell <= 400 ms, Bash <= empty + 72 ms).
// The guard path (one $.http.fetch round trip and one $.process.run of the probe with a command on stdin)
// runs with --guard: a probe session with tasks `fetch,classify` against a local stub server.
// Usage: node k8-cold-start.mjs [--install] [--guard] [--n 5]
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  REPO_ROOT,
  HERE,
  appendJsonl,
  cpSync,
  existsSync,
  kdir,
  parseArgs,
  probeSession,
  rmSync,
  writeFileSync,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const dir = kdir('k8');
const electron = join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const N = Number(a.n ?? 5);

if (a.install || !existsSync(join(dir, 'node_modules', 'unbash'))) {
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'k8-scratch', private: true, version: '0.0.0' }),
  );
  const r = spawnSync(
    'npm',
    [
      'install',
      'unbash@6.0.5',
      'web-tree-sitter@0.27.2',
      'tree-sitter-powershell@0.26.6',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
    ],
    { cwd: dir, shell: true, encoding: 'utf8' },
  );
  console.log(`npm install: exit ${r.status}`);
}
cpSync(join(HERE, 'k8-probe.cjs'), join(dir, 'k8-probe.cjs'));
const script = join(dir, 'k8-probe.cjs');

const median = (xs) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
const cases = {
  empty: ['empty'],
  bash: ['bash', 'git push --force origin main && echo "done $(date)"'],
  ps: ['ps', 'git push --force origin main; Write-Output "done $(Get-Date)"'],
};
// `*-exit` ends the process with process.exit(0) right after the output (K8_EXIT=1); the plain case waits for
// the event loop to drain, which web-tree-sitter keeps open for about a second.
cases['bash-exit'] = cases.bash;
cases['ps-exit'] = cases.ps;
const out = { n: N, electron: electron.replace(REPO_ROOT, '<repo>'), cases: {} };
for (const [name, argv] of Object.entries(cases)) {
  const times = [];
  let sample = '';
  for (let i = 0; i < N; i++) {
    const t = process.hrtime.bigint();
    const r = spawnSync(electron, [script, ...argv], {
      cwd: dir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ...(name.endsWith('-exit') ? { K8_EXIT: '1' } : {}),
      },
      encoding: 'utf8',
      windowsHide: true,
    });
    times.push(Number((process.hrtime.bigint() - t) / 1_000_000n));
    sample = (r.stdout + r.stderr).trim().slice(0, 120) || `exit ${r.status}`;
  }
  out.cases[name] = { times, first: times[0], median: median(times), sample };
}
out.verdict = {
  psMedianLe400: out.cases.ps.median <= 400,
  psExitMedianLe400: out.cases['ps-exit'].median <= 400,
  bashMinusEmptyMs: out.cases.bash.median - out.cases.empty.median,
  bashLe72OverEmpty: out.cases.bash.median - out.cases.empty.median <= 72,
  bashExitMinusEmptyMs: out.cases['bash-exit'].median - out.cases.empty.median,
};

if (a.guard) {
  // Local stub: answers POST /ping with a small JSON body.
  const stub = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${stub.address().port}`;
  const gdir = join(kdir('k8'), 'guard');
  rmSync(gdir, { recursive: true, force: true });
  kdir('k8/guard');
  const res = await probeSession({
    name: 'guard',
    dir: gdir,
    env: {
      ORCH_K_TASKS: 'fetch,classify',
      ORCH_K_N: String(a.gn ?? 10),
      ORCH_K_STUB: url,
      ORCH_K_ELECTRON: electron,
      ORCH_K_PROBE_SCRIPT: script,
    },
    prompt:
      'Run exactly this shell command with the Bash tool once and reply DONE. Do not change it: echo K_PROBE_K8',
  });
  stub.close();
  out.guard = {
    status: res.status,
    records: res.records.map((r) => ({ fetch: r.fetch, classify: r.classify })),
  };
}
appendJsonl(join(dir, 'results.jsonl'), out);
console.log(JSON.stringify(out, null, 2));
