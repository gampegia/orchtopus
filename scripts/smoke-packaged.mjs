// Packaged build smoke test: checks the Electron fuses of release/win-unpacked/Orchtopus.exe,
// starts the app, runs the hook launcher with the app down and proves that NODE_OPTIONS and
// --inspect are ignored. Prints one PASS or FAIL line per check (like scripts/smoke-native.js).
// Run it with `npm run smoke:packaged` (it packages first). Exit 0 only when every check passes.
// Evidence: EV-I20 in docs/evidence/claude-code-setup.md.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { FuseState, FuseV1Options, getCurrentFuseWire } = require('@electron/fuses');
// The unfused control: the plain Electron binary of node_modules (the e2e tests launch it too).
const controlExe = require('electron');

const TIMEOUT_MS = 30_000;
const POLL_MS = 100;
const root = resolve(import.meta.dirname, '..');
const exe = join(root, 'release', 'win-unpacked', 'Orchtopus.exe');

// What electron-builder.yml sets (tooling/electron-builder-config.test.ts pins the same list).
const EXPECTED_FUSES = {
  RunAsNode: FuseState.ENABLE,
  EnableNodeOptionsEnvironmentVariable: FuseState.DISABLE,
  EnableNodeCliInspectArguments: FuseState.DISABLE,
  EnableEmbeddedAsarIntegrityValidation: FuseState.ENABLE,
  OnlyLoadAppFromAsar: FuseState.ENABLE,
  GrantFileProtocolExtraPrivileges: FuseState.DISABLE,
};

let failed = 0;
let passed = 0;

function pass(name, detail) {
  passed += 1;
  console.log(`PASS ${name}: ${detail}`);
}

function fail(name, detail) {
  failed += 1;
  console.log(`FAIL ${name}: ${detail}`);
}

// First line only: the output contract is one line per check.
function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0];
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

// The environment of every child: no inherited variable that changes how Electron starts.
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

/** Ends a process and everything it started. */
function killTree(pid) {
  return new Promise((done) => {
    if (pid === undefined) {
      done();
      return;
    }
    const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {
      done();
    });
    killer.on('exit', () => {
      done();
    });
  });
}

/**
 * Starts a process. `done` resolves with the exit code (null after a timeout); `stop` kills the
 * tree. Output is collected, so a check can read what the process printed.
 */
function start(file, args, { env, input, verbatim = false } = {}) {
  const child = spawn(file, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
  });
  const run = { child, stdout: '', stderr: '', exited: false, exitCode: null, timedOut: false };
  child.stdout.on('data', (chunk) => {
    run.stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    run.stderr += String(chunk);
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(input ?? '');
  run.done = new Promise((finish) => {
    const timer = setTimeout(() => {
      run.timedOut = true;
      void killTree(child.pid).then(() => {
        finish(run);
      });
    }, TIMEOUT_MS);
    const ended = (code) => {
      clearTimeout(timer);
      run.exited = true;
      run.exitCode = code;
      finish(run);
    };
    child.on('error', (error) => {
      run.stderr += `spawn error: ${errorMessage(error)}`;
      ended(null);
    });
    child.on('exit', (code) => {
      ended(code);
    });
  });
  run.stop = async () => {
    // An exited process may have a reused pid: never kill it.
    if (run.exited) return;
    await killTree(child.pid);
    await Promise.race([run.done, sleep(5000)]);
  };
  return run;
}

async function waitFor(condition, run) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (condition()) return true;
    if (run.exited) return condition();
    await sleep(POLL_MS);
  }
  return condition();
}

function checkFuses(name) {
  return getCurrentFuseWire(exe).then((wire) => {
    const wrong = [];
    for (const [fuse, state] of Object.entries(EXPECTED_FUSES)) {
      const actual = wire[FuseV1Options[fuse]];
      if (actual !== state) {
        wrong.push(
          `${fuse} is ${FuseState[actual] ?? String(actual)}, expected ${FuseState[state]}`,
        );
      }
    }
    if (wrong.length === 0) pass(name, `${Object.keys(EXPECTED_FUSES).length} fuses as expected`);
    else fail(name, wrong.join('; '));
  });
}

async function checkAppStarts(name, paths, appEnv) {
  const app = start(exe, [], { env: appEnv });
  try {
    const found = await waitFor(() => existsSync(paths.apiFile), app);
    if (found) pass(name, 'api.json written, so the packaged app started');
    else {
      const tail = (app.stderr || app.stdout).trim().split(/\r?\n/).slice(-1)[0] ?? '';
      const how = app.exited ? `exited with ${String(app.exitCode)}` : 'still running';
      fail(name, `no api.json within ${String(TIMEOUT_MS / 1000)} s (app ${how}) ${tail}`);
    }
  } finally {
    await app.stop();
  }
}

async function checkLauncher(name, paths) {
  if (!existsSync(paths.launcher)) {
    fail(name, `no launcher at ${paths.launcher}`);
    return;
  }
  const stopEvent = JSON.stringify({ hook_event_name: 'Stop', session_id: 'fake-session' });
  // ORCHTOPUS_STATE only: the app is down and no session is named, so the helper spools.
  const run = start('cmd.exe', ['/d', '/s', '/c', `""${paths.launcher}" state"`], {
    env: childEnv({ ORCHTOPUS_STATE: paths.stateRoot }),
    input: stopEvent,
    verbatim: true,
  });
  try {
    await run.done;
    if (run.timedOut) {
      fail(name, `launcher did not finish in ${String(TIMEOUT_MS / 1000)} s`);
      return;
    }
    const line = existsSync(paths.spoolFile)
      ? readFileSync(paths.spoolFile, 'utf8')
          .split(/\r?\n/)
          .find((text) => text !== '')
      : undefined;
    let hook = '';
    try {
      hook = JSON.parse(line ?? '{}').hook ?? '';
    } catch {
      hook = '';
    }
    if (run.exitCode === 0 && hook === 'Stop') {
      pass(name, 'exit 0 and the Stop event is in the spool');
    } else {
      fail(
        name,
        `exit ${String(run.exitCode)}, spool line ${line === undefined ? 'missing' : `hook "${hook}"`} ${run.stderr.trim().split(/\r?\n/)[0] ?? ''}`,
      );
    }
  } finally {
    await run.stop();
  }
}

/** Runs `file` in Node mode with extra environment and arguments; resolves with the run. */
async function runAsNode(file, args, extraEnv) {
  const run = start(file, args, { env: childEnv({ ELECTRON_RUN_AS_NODE: '1', ...extraEnv }) });
  try {
    await run.done;
    return run;
  } finally {
    await run.stop();
  }
}

async function checkNodeOptions(name, work) {
  const marker = join(work, 'node-options-marker.txt');
  const reached = join(work, 'noop-reached.txt');
  const script = join(work, 'node-options-marker.js');
  const noop = join(work, 'noop.js');
  writeFileSync(
    script,
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
`,
  );
  // The reached marker proves the binary ran the script in Node mode and did not crash first.
  writeFileSync(
    noop,
    `require('node:fs').writeFileSync(${JSON.stringify(reached)}, 'ran');
`,
  );
  const env = { NODE_OPTIONS: `--require=${JSON.stringify(script)}` };

  // Control first: the unfused binary must run both scripts, or the check proves nothing.
  const control = await runAsNode(controlExe, [noop], env);
  if (!existsSync(marker) || !existsSync(reached) || control.exitCode !== 0) {
    fail(
      name,
      `control did not run NODE_OPTIONS and noop.js (exit ${String(control.exitCode)}): the check is blind`,
    );
    return;
  }
  rmSync(marker, { force: true });
  rmSync(reached, { force: true });
  const packaged = await runAsNode(exe, [noop], env);
  if (packaged.timedOut)
    fail(name, `packaged exe did not finish in ${String(TIMEOUT_MS / 1000)} s`);
  else if (!existsSync(reached) || packaged.exitCode !== 0) {
    fail(name, `packaged exe did not run noop.js in Node mode (exit ${String(packaged.exitCode)})`);
  } else if (existsSync(marker))
    fail(name, 'the packaged exe ran the NODE_OPTIONS --require script');
  else pass(name, 'noop.js ran, exit 0, --require script not run (control ran it)');
}

// The fuse stops --inspect only when Electron starts as an app, not in Node mode (observed:
// with ELECTRON_RUN_AS_NODE=1 the packaged exe still opens the inspector), so this check starts
// both binaries as apps. The inspector line is printed before the app is ready.
const INSPECTOR_LINE = /Debugger listening/;

async function checkInspect(name, work, appEnv) {
  const noop = join(work, 'noop.js');
  writeFileSync(noop, '');
  const printed = (run) => INSPECTOR_LINE.test(run.stderr + run.stdout);

  // Control first: the unfused binary must open the inspector, or the check proves nothing.
  const control = start(controlExe, ['--inspect=0', noop], { env: childEnv({}) });
  let controlListened;
  try {
    controlListened = await waitFor(() => printed(control), control);
  } finally {
    await control.stop();
  }
  if (!controlListened) {
    fail(name, 'control printed no "Debugger listening": the check is blind');
    return;
  }

  const apiFile = join(work, 'inspect-data', 'api.json');
  const env = { ...appEnv, ORCHTOPUS_DATA_DIR: join(work, 'inspect-data') };
  const packaged = start(exe, ['--inspect=0', noop], { env });
  try {
    const started = await waitFor(() => existsSync(apiFile) || printed(packaged), packaged);
    await sleep(1000);
    if (printed(packaged)) fail(name, 'the packaged exe opened an inspector');
    else if (!started)
      fail(name, `the packaged app did not start (exit ${String(packaged.exitCode)})`);
    else pass(name, 'app started with --inspect=0 and no inspector opened (control opened one)');
  } finally {
    await packaged.stop();
  }
}

async function guarded(name, check) {
  try {
    await check();
  } catch (error) {
    fail(name, errorMessage(error));
  }
}

async function main() {
  if (!existsSync(exe)) {
    fail('package', `${exe} is missing: run npm run smoke:packaged, which packages first`);
    return;
  }
  const work = mkdtempSync(join(tmpdir(), 'orchtopus-smoke-'));
  try {
    // The state folder follows ORCHTOPUS_DATA_DIR (src/main/data-folder.ts).
    const stateRoot = join(work, 'sp ace', 'data'); // a space in the path, as in a real profile
    mkdirSync(stateRoot, { recursive: true });
    const paths = {
      stateRoot,
      apiFile: join(stateRoot, 'api.json'),
      launcher: join(stateRoot, 'bin', 'orchtopus-hook.cmd'),
      spoolFile: join(stateRoot, 'spool', 'events.jsonl'),
    };
    const appEnv = childEnv({ ORCHTOPUS_DATA_DIR: stateRoot, ORCHTOPUS_BACKGROUND_WINDOW: '1' });
    await guarded('fuses', () => checkFuses('fuses'));
    await guarded('app starts', () => checkAppStarts('app starts', paths, appEnv));
    await guarded('launcher', () => checkLauncher('launcher', paths));
    await guarded('NODE_OPTIONS ignored', () => checkNodeOptions('NODE_OPTIONS ignored', work));
    await guarded('--inspect ignored', () => checkInspect('--inspect ignored', work, appEnv));
  } finally {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      console.log(`INFO cleanup: could not remove ${work}`);
    }
  }
}

try {
  await main();
} catch (error) {
  fail('unexpected', errorMessage(error));
}
const CHECKS = 5;
const ok = failed === 0 && passed === CHECKS;
console.log(
  ok
    ? 'packaged smoke: all checks passed'
    : `packaged smoke: ${String(failed)} check(s) failed, ${String(passed)} of ${String(CHECKS)} passed`,
);
process.exit(ok ? 0 : 1);
