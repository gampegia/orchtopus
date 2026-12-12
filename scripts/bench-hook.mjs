// Cold-start check of the hook (spec 3.7, plan Task 21 step 5). It installs the built launcher
// and helper into a temp state folder with the app's own installer, then times five fresh runs
// each of the launcher in `check` mode with a Bash and a PowerShell fixture, and of an empty
// script under the same Electron (the bare start). Both go through cmd.exe, as Claude Code
// starts a hook, so the shell's own cost is in every number. It prints the medians and fails
// only above twice the ceiling, because shared runners vary:
//   PowerShell hook  at most 400 ms          (EV-H13)
//   Bash hook        at most bare + 72 ms    (EV-H12)
//   guard path       at most 400 ms          (plan Task 1, K8): the guard's warm-app request
//                    (a loopback round trip, timed here against a stub) plus the Bash hook
// The fixtures are benign commands without git, so the helper decides locally and prints nothing.
// Needs `npm run build` first (out/main/hook-helper.js and the two wasm files).
//
//   node scripts/bench-hook.mjs     (or npm run bench:hook)
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const electron = require('electron');
const root = resolve(import.meta.dirname, '..');

const RUNS = 5;
const TIMEOUT_MS = 30_000;
/** The ceilings of spec 3.7 (milliseconds); the check fails above twice each. */
const POWERSHELL_CEILING_MS = 400;
const BASH_EXTRA_MS = 72;
const GUARD_CEILING_MS = 400;
const FAIL_FACTOR = 2;

const SESSION = 'acme-bench';
const BLOCKED_ENV = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'ORCHTOPUS_DATA_DIR',
  'ORCHTOPUS_STATE_DIR',
  'ORCHTOPUS_STATE',
  'ORCHTOPUS_SESSION',
  'ORCHTOPUS_BACKGROUND_WINDOW',
]);

function childEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!BLOCKED_ENV.has(key.toUpperCase())) env[key] = value;
  }
  return { ...env, ...extra };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const round = (ms) => Math.round(ms);

/** Ends cmd.exe and everything it started: `child.kill()` would leave Electron running. */
function killTree(pid) {
  if (pid === undefined) return;
  try {
    execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // Already gone.
  }
}

/** One fresh process through cmd.exe. Resolves with the wall time, the exit code and the output. */
function run(commandLine, { env, input }) {
  return new Promise((done) => {
    const started = performance.now();
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
    const timer = setTimeout(() => {
      killTree(child.pid);
      done({ ms: Infinity, code: null, stdout, stderr: `${stderr}timeout` });
    }, TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ ms: Infinity, code: null, stdout, stderr: String(error) });
    });
    // `close`, not `exit`: the output is complete, and the stdio of a hook child is closed.
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ ms: performance.now() - started, code, stdout, stderr });
    });
  });
}

/**
 * Five rounds; in each round every variant runs once, so a slow moment of the machine hits all
 * of them alike. Throws when a run does not pass cleanly, so a broken fixture never looks fast.
 */
async function timeRounds(variants) {
  const times = Object.fromEntries(variants.map((v) => [v.name, []]));
  for (let i = 0; i < RUNS; i += 1) {
    for (const variant of variants) {
      const result = await run(variant.commandLine, variant.options);
      if (result.code !== 0 || result.stdout.trim() !== '') {
        const line = (result.stderr || result.stdout).trim().split(/\r?\n/)[0] ?? '';
        throw new Error(
          `${variant.name}: run ${String(i + 1)} exited with ${String(result.code)} ${line}`,
        );
      }
      times[variant.name].push(result.ms);
    }
  }
  return times;
}

/** The app's own installer, bundled the way the tests bundle the helper. */
async function installHook(tmp, state) {
  const { buildStandaloneCjs } = await import('../tooling/standalone-bundle-plugin.ts');
  const entry = join(tmp, 'install-entry.ts');
  const slash = (path) => path.replaceAll('\\', '/');
  writeFileSync(
    entry,
    [
      `export { installHookFiles } from '${slash(join(root, 'src/main/hooks/install.ts'))}';`,
      `export { resolveDataPaths, sessionFiles } from '${slash(join(root, 'src/main/data-folder.ts'))}';`,
    ].join('\n'),
  );
  const outFile = join(tmp, 'install-bundle.cjs');
  await buildStandaloneCjs({ entry, outFile });
  const { installHookFiles, resolveDataPaths, sessionFiles } = require(outFile);
  const paths = resolveDataPaths({
    env: { ORCHTOPUS_DATA_DIR: state, ORCHTOPUS_STATE_DIR: state },
    appData: state,
  });
  const helperBundle = join(root, 'out', 'main', 'hook-helper.js');
  for (const file of [
    helperBundle,
    join(root, 'out', 'main', 'web-tree-sitter.wasm'),
    join(root, 'out', 'main', 'tree-sitter-powershell.wasm'),
  ]) {
    if (!existsSync(file)) throw new Error(`${file} is missing; run npm run build first`);
  }
  await installHookFiles(paths, { exePath: electron, helperBundle });
  return { paths, files: sessionFiles(paths, SESSION) };
}

/** The session context the helper's detector reads (classify-port.ts), without git. */
function writeContext(files, tmp) {
  const worktree = join(tmp, 'worktree');
  const home = join(tmp, 'home');
  const hooks = join(tmp, 'no-hooks');
  for (const dir of [worktree, home, hooks]) mkdirSync(dir, { recursive: true });
  mkdirSync(files.dir, { recursive: true });
  writeFileSync(
    files.context,
    JSON.stringify({
      v: 1,
      worktree,
      projectId: 'acme-app',
      protectedBranches: ['main'],
      gitExe: null,
      hooksDir: hooks,
      home,
      dataDir: join(tmp, 'data'),
      ruleSettings: { disabled: [], enabled: [], exemptRegenerable: true },
      projectRules: [],
    }),
  );
  return worktree;
}

function fixture(tool, command, worktree) {
  return JSON.stringify({
    hook_event_name: 'PreToolUse',
    session_id: 'claude-session-bench',
    tool_name: tool,
    tool_input: { command },
    tool_use_id: 'toolu_bench',
    cwd: worktree,
  });
}

/** Five loopback round trips to a stub app: the guard's warm-app request. */
async function timeGuardRequest() {
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  const times = [];
  try {
    for (let i = 0; i < RUNS; i += 1) {
      const started = performance.now();
      const res = await fetch(`http://127.0.0.1:${String(port)}/v1/danger/classify`, {
        method: 'POST',
        body: '{}',
      });
      await res.text();
      times.push(performance.now() - started);
    }
  } finally {
    server.close();
  }
  return times;
}

let failed = false;

function report(name, medianMs, firstMs, ceilingMs) {
  const limit = ceilingMs * FAIL_FACTOR;
  const over = medianMs > limit;
  if (over) failed = true;
  console.log(
    `${over ? 'FAIL' : 'PASS'} ${name}: median ${String(round(medianMs))} ms (first ${String(round(firstMs))} ms), ` +
      `ceiling ${String(round(ceilingMs))} ms, fails above ${String(round(limit))} ms`,
  );
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'orchtopus-bench-'));
  try {
    const state = join(tmp, 'state');
    mkdirSync(state, { recursive: true });
    const { paths, files } = await installHook(tmp, state);
    const worktree = writeContext(files, tmp);
    const empty = join(tmp, 'empty.js');
    writeFileSync(empty, '');

    const env = childEnv({ ORCHTOPUS_STATE: state, ORCHTOPUS_SESSION: SESSION });
    const launcher = `"${paths.launcher}" check`;
    const times = await timeRounds([
      {
        name: 'bare Electron',
        commandLine: `set ELECTRON_RUN_AS_NODE=1&& "${electron}" "${empty}"`,
        options: { env: childEnv({}) },
      },
      {
        name: 'Bash hook',
        commandLine: launcher,
        options: { env, input: fixture('Bash', 'ls -la src', worktree) },
      },
      {
        name: 'PowerShell hook',
        commandLine: launcher,
        options: {
          env,
          input: fixture(
            'PowerShell',
            'Get-ChildItem -Path src | Select-Object -First 3',
            worktree,
          ),
        },
      },
    ]);
    const bare = times['bare Electron'];
    const bash = times['Bash hook'];
    const powershell = times['PowerShell hook'];
    const fetches = await timeGuardRequest();

    const bareMedian = median(bare);
    console.log(
      `INFO bare Electron: median ${String(round(bareMedian))} ms (first ${String(round(bare[0]))} ms)`,
    );
    report('Bash hook', median(bash), bash[0], bareMedian + BASH_EXTRA_MS);
    report('PowerShell hook', median(powershell), powershell[0], POWERSHELL_CEILING_MS);
    report(
      'guard path (warm-app request + Bash hook)',
      median(fetches) + median(bash),
      fetches[0] + bash[0],
      GUARD_CEILING_MS,
    );
  } finally {
    // A temp folder that cannot be removed (a process still holds it) must not hide the result
    // or the error of the run above: it is only reported.
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      console.log(`WARN bench-hook: could not remove ${tmp}: ${String(error)}`);
    }
  }
}

main().then(
  () => {
    process.exit(failed ? 1 : 0);
  },
  (error) => {
    console.log(`FAIL bench-hook: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
