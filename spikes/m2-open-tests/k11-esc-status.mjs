// K11: Esc while a PreToolUse hook holds the call. What do `claude agents --json` and the hook events say?
// `claude agents --json` lists only background sessions (an interactive `claude` does not show), so the session is
// `claude --bg`, attached with `claude attach <id>` in a ConPTY (how Orchtopus runs sessions). A `wait` stand-in
// on PreToolUse (Bash) holds the call; `log` stand-ins record PostToolUse, Stop, StopFailure, UserPromptSubmit,
// Notification. agents --json is polled every second; Esc is typed into the attached terminal during the wait.
// Pass: during the wait `agents` shows busy/working; after Esc `status` goes to idle and no Stop arrives within 10 s.
// Usage: node k11-esc-status.mjs [--run r1]
import { join } from 'node:path';
import {
  agents,
  alive,
  appendJsonl,
  kdir,
  parseArgs,
  readLines,
  readdirSync,
  rmSync,
  sleep,
  standInHook,
  startBg,
  startPty,
  until,
  writeSettings,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const name = String(a.run ?? 'r1');
const dir = join(kdir('k11'), name);
rmSync(dir, { recursive: true, force: true });
kdir(`k11/${name}`);
const log = (event) => ({ matcher: '*', hooks: [standInHook('log', dir, `k11-${event}`)] });
const settings = writeSettings(join(dir, 'settings.json'), {
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [standInHook('wait', dir, 'k11-wait', {}, ['--ms', '90000'])] },
    ],
    PostToolUse: [log('PostToolUse')],
    Stop: [log('Stop')],
    StopFailure: [log('StopFailure')],
    UserPromptSubmit: [log('UserPromptSubmit')],
    Notification: [log('Notification')],
  },
});
const s = startBg({
  name: `k11-${name}`,
  args: [
    '--permission-mode',
    'default',
    '--settings',
    settings,
    '--debug-file',
    join(dir, 'debug.log'),
  ],
  prompt:
    'Run exactly this shell command with the Bash tool once, then reply DONE. Do not change it: echo K11_PROBE',
});
const out = { run: name, id: s.id };
const t0 = Date.now();
const samples = [];
let stopSampling = false;
const sampler = (async () => {
  while (!stopSampling) {
    const list = await agents();
    const me = Array.isArray(list) ? list.find((x) => x.id === s.id) : undefined;
    samples.push({
      t: Date.now(),
      status: me?.status,
      state: me?.state,
      waitingFor: me?.waitingFor,
      raw: me ? undefined : list,
    });
    await sleep(1000);
  }
})();
const events = () => readLines(join(dir, 'events.jsonl'));
let pty;
try {
  const pidFile = await until(
    () => readdirSync(dir).find((f) => f.startsWith('pid-')),
    90_000,
    300,
  );
  out.waitStarted = Boolean(pidFile);
  if (pidFile) {
    const pid = Number(pidFile.slice(4));
    await sleep(5000); // the wait is on; sample agents
    out.duringWait = samples
      .filter((x) => x.t > Date.now() - 4500)
      .map((x) => `${x.status}/${x.state}${x.waitingFor ? `/${x.waitingFor}` : ''}`);
    pty = startPty({ name: `k11-${name}`, args: ['attach', s.id] });
    await sleep(7000); // let the attached TUI draw; keys sent earlier are dropped
    out.screenBeforeEsc = pty.snap('before-esc');
    const tEsc = pty.key('esc');
    out.escAt = tEsc - t0;
    await sleep(Number(a.after ?? 15) * 1000);
    out.screenAfterEsc = pty.snap('after-esc');
    out.hookAliveAfterEsc = alive(pid);
    out.afterEsc = samples
      .filter((x) => x.t >= tEsc - 1000)
      .map(
        (x) =>
          `${((x.t - tEsc) / 1000).toFixed(1)}s ${x.status}/${x.state}${x.waitingFor ? `/${x.waitingFor}` : ''}`,
      );
    const ev = events().filter((e) => !e.answered);
    out.hookEvents = ev.map((e) => `${((e.at - tEsc) / 1000).toFixed(1)}s ${e.event}`);
    out.stopWithin10s = ev.some((e) => e.event === 'Stop' && e.at >= tEsc && e.at <= tEsc + 10_000);
  }
} finally {
  stopSampling = true;
  await sampler;
  if (pty) await pty.close();
}
out.statesSeen = [
  ...new Set(samples.map((x) => `${x.status}/${x.state}${x.waitingFor ? `/${x.waitingFor}` : ''}`)),
];
appendJsonl(join(dir, '..', 'results.jsonl'), out);
console.log(
  JSON.stringify({ ...out, screenBeforeEsc: undefined, screenAfterEsc: undefined }, null, 2),
);
console.log(
  `--- before Esc ---\n${out.screenBeforeEsc ?? ''}\n--- after Esc ---\n${out.screenAfterEsc ?? ''}`,
);
