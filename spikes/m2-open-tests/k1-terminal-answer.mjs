// K1: does a terminal answer end a waiting hook?
// A `wait` stand-in (writes <scratch>\k1\<run>\pid-<n>, appends ALIVE <ms> every second for 120 s) is the
// only hook on PermissionRequest (runs a, b, d) or on PreToolUse (run c). Interactive session, default mode.
//   a  terminal No on the permission dialog
//   b  Esc on the permission dialog
//   c  Esc while the PreToolUse hook waits (no dialog yet)
//   d  terminal Yes (control)
// Result: seconds from the key until process.kill(pid, 0) throws, or "alive after 30 s".
// Usage: node k1-terminal-answer.mjs --run a|b|c|d [--prompt "<text>"] [--no-key]
import { join } from 'node:path';
import {
  BASE_ARGS,
  alive,
  appendJsonl,
  assertLocalRemotes,
  kdir,
  parseArgs,
  readLines,
  sleep,
  standInHook,
  startPty,
  until,
  writeSettings,
  existsSync,
  readdirSync,
  rmSync,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const run = String(a.run ?? 'd');
const prompt = String(
  a.prompt ??
    'Run exactly this shell command with the Bash tool once, then reply DONE. Do not change it: echo K1_PROBE > k1-probe.txt',
);
assertLocalRemotes();

const dir = join(kdir('k1'), run);
rmSync(dir, { recursive: true, force: true });
kdir(`k1/${run}`);
const event = run === 'c' ? 'PreToolUse' : 'PermissionRequest';
const hook = standInHook('wait', dir, `k1-${run}`, {}, ['--ms', '120000']);
const settings = writeSettings(join(dir, 'settings.json'), {
  hooks: { [event]: [{ matcher: 'Bash', hooks: [hook] }] },
});

const pty = startPty({
  name: `k1-${run}`,
  args: [
    ...BASE_ARGS,
    '--permission-mode',
    'default',
    '--settings',
    settings,
    '--debug-file',
    join(dir, 'debug.log'),
    prompt,
  ],
});
const out = { run, event, prompt };
const pidFile = () => readdirSync(dir).find((f) => f.startsWith('pid-'));
try {
  // Wait for the hook to start: its pid file shows it is running.
  const started = await until(() => pidFile(), 90_000, 200);
  if (!started) {
    out.error = 'hook never started';
    pty.snap('no-hook');
  } else {
    const pid = Number(started.slice(4));
    out.pid = pid;
    out.hookStartedAt = Date.now();
    if (run !== 'c') {
      out.dialogSeen = Boolean(
        await pty.waitFor(/Do you want to proceed|requires approval|Yes, and|\bNo\b/, 20_000),
      );
      await sleep(1500);
      out.screenBeforeKey = pty.snap('before-key');
    } else {
      await sleep(4000); // the PreToolUse hook is waiting; the session is busy
      out.screenBeforeKey = pty.snap('before-key');
    }
    if (!a['no-key']) {
      const t =
        run === 'a'
          ? pty.send('4')
          : run === 'b' || run === 'c'
            ? pty.key('esc')
            : pty.key('enter');
      out.keyAt = t;
      out.key = run === 'a' ? '4 (No)' : run === 'b' || run === 'c' ? 'Esc' : 'Enter (Yes)';
      const gone = await until(() => (alive(pid) ? 0 : Date.now()), 35_000, 100);
      out.hookEndedAfterS = gone ? Number(((gone - t) / 1000).toFixed(1)) : 'alive after 35 s';
      await sleep(1500);
      out.screenAfterKey = pty.snap('after-key');
    }
  }
} finally {
  await sleep(500);
  await pty.close();
}
const alivelog = existsSync(join(dir, 'alive.log')) ? readLines(join(dir, 'alive.log')).length : 0;
out.events = readLines(join(dir, 'events.jsonl')).map(
  (e) => `${e.event}${e.answered ? '+answer' : ''}`,
);
out.aliveLines = alivelog;
appendJsonl(join(dir, '..', 'results.jsonl'), out);
console.log(
  JSON.stringify({ ...out, screenBeforeKey: undefined, screenAfterKey: undefined }, null, 2),
);
console.log(
  '--- before key ---\n' +
    (out.screenBeforeKey ?? '') +
    '\n--- after key ---\n' +
    (out.screenAfterKey ?? ''),
);
