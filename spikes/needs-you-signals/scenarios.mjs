// Scenarios for the spike questions. Each one starts its own background
// session(s), drives them through one attached PTY (or none), logs its steps
// and writes summary records to logs/results.jsonl.
//
// Usage: node scenarios.mjs <name> [--n 10]
// Needs receiver.mjs and watch.mjs running.
import {
  attach,
  lastAgents,
  mark,
  result,
  startBg,
  stopAndRemove,
  waitAgents,
  waitHook,
  waitLog,
} from './drive.mjs';
import { parseArgs, paths, readJson, sleep, writeJson } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
const name = a._[0];
const N = Number(a.n ?? 10);

const PERM_CMD = (n) =>
  `Run exactly this shell command with the Bash tool once, then reply DONE. Do not change it: node -e "require('fs').writeFileSync('probe-${n}.txt','${n}')"`;
const PROMPT_RE = /requires approval|Do you want to proceed/;

// Policy keys carry the session id ("<event>@<id>"), so parallel scenarios do not mix.
function setPolicy(patch) {
  writeJson(paths.policy, { ...readJson(paths.policy, {}), ...patch });
}
function clearPolicy(id) {
  const p = readJson(paths.policy, {});
  writeJson(
    paths.policy,
    Object.fromEntries(Object.entries(p).filter(([k]) => !k.endsWith(`@${id}`))),
  );
}

async function readySession({ settings = 'base', label, effort = 'low' }) {
  const s = startBg({ settings, effort, prompt: 'Reply with the single word READY.' });
  await waitHook(s.id, 'Stop', { since: s.t0, timeoutMs: 90_000 });
  await sleep(2000);
  const pty = attach(s.id, `${label}-${s.id}`);
  await pty.waitScreen(/❯|>/, 20_000);
  await sleep(6000); // keys sent before the TUI is ready are dropped
  return { ...s, pty };
}

/** Time from `since` until agents --json first shows a state other than working. */
async function leaveWorking(id, since, timeoutMs) {
  const hit = await waitAgents(id, (r) => r.state !== 'working', { since, timeoutMs });
  return hit;
}

const scenarios = {
  // Q1 + Q2: unattached sessions. Permission prompt, text question, AskUserQuestion.
  async 'q1-unattached'() {
    const runs = [
      ['perm', PERM_CMD('u1')],
      [
        'textq',
        'Ask me which of two file names I prefer for a new export helper: export-csv.js or report-export.js. Ask in plain text, use no tools, then stop and wait for my answer.',
      ],
      [
        'askq',
        'Use the AskUserQuestion tool to ask me one question: should the new export format be CSV or JSON? Then wait for my answer.',
      ],
      ['done', 'Reply with the single word OK.'],
    ];
    const ids = [];
    for (const [label, prompt] of runs) {
      const s = startBg({ prompt });
      ids.push(s.id);
      mark(s.id, 'scenario', { name: `q1-unattached-${label}` });
    }
    mark('-', 'waiting', { note: 'unattached for 150 s' });
    await sleep(150_000);
    for (const id of ids) result('q1-unattached', { id, last: lastAgents(id) });
  },

  // Q1 + Q2 attached: same three cases with the app's PTY attached; then answer.
  async 'q1-attached'() {
    const s = await readySession({ label: 'q1att' });
    const { id, pty } = s;
    // permission prompt: let it wait 75 s, then Esc
    let t = Date.now();
    await pty.send(PERM_CMD('a1'));
    const shown = await pty.waitScreen(PROMPT_RE, 60_000);
    mark(id, 'prompt-on-screen', { at: shown });
    await sleep(75_000);
    pty.snap('perm');
    pty.key('esc');
    await sleep(70_000);
    // text question, stay 75 s
    await pty.send(
      'Ask me which of two file names I prefer for a new export helper: export-csv.js or report-export.js. Ask in plain text, use no tools, then stop and wait for my answer.',
    );
    await sleep(75_000);
    pty.snap('textq');
    // AskUserQuestion: stay 75 s, then pick the first option
    await pty.send(
      'Use the AskUserQuestion tool to ask me one question: should the new export format be CSV or JSON? Then wait for my answer.',
    );
    await sleep(75_000);
    pty.snap('askq');
    pty.key('enter');
    await sleep(20_000);
    pty.snap('askq-answered');
    await pty.close();
    result('q1-attached', { id, t });
  },

  // Q3a: stale after a normal Stop, N turns in one attached session.
  async 'q3-stop'() {
    const { id, pty } = await readySession({ label: 'q3stop' });
    for (let n = 1; n <= N; n++) {
      const since = Date.now();
      await pty.send(`Reply with the single word OK${n}.`);
      const stop = await waitHook(id, 'Stop', { since, timeoutMs: 60_000 });
      const left = stop && (await leaveWorking(id, stop.t, 60_000));
      result('q3-stop', {
        id,
        n,
        stopT: stop?.t,
        doneT1: left?.t1,
        doneT0: left?.t0,
        state: left?.state,
        status: left?.status,
      });
      await sleep(4000);
    }
    await pty.close();
  },

  // Q3b: Esc on a permission prompt, N times. Watch agents for 45 s after Esc.
  async 'q3-esc'() {
    const { id, pty } = await readySession({ label: 'q3esc' });
    for (let n = 1; n <= N; n++) {
      await pty.send(PERM_CMD(`e${n}`));
      const shown = await pty.waitScreen(PROMPT_RE, 60_000);
      await sleep(2500);
      const escT = Date.now();
      pty.key('esc');
      mark(id, 'esc', { n, shown });
      await sleep(45_000);
      const after = (await import('./lib.mjs'))
        .readJsonl(paths.agents)
        .filter((r) => r.id === id && r.t1 >= escT);
      result('q3-esc', {
        id,
        n,
        escT,
        shown,
        after: after.map((r) => ({
          dt: r.t1 - escT,
          s: `${r.state}/${r.status}/${r.waitingFor ?? ''}`,
        })),
        last: lastAgents(id),
      });
    }
    await pty.close();
  },

  // Q3b, validated: Esc only once the PermissionRequest hook has fired, a fresh
  // session every 3 samples (after repeated rejections the model stops calling
  // Bash), 75 s of watching after each Esc (long enough for idle_prompt).
  async 'q3-esc2'() {
    const { readJsonl } = await import('./lib.mjs');
    let s;
    for (let n = 1; n <= N; n++) {
      if ((n - 1) % 3 === 0) {
        if (s) await s.pty.close();
        s = await readySession({ label: `q3esc2-${n}` });
      }
      const { id, pty } = s;
      const since = Date.now();
      await pty.send(PERM_CMD(`v${n}`));
      const req = await waitHook(id, 'PermissionRequest', { since, timeoutMs: 40_000 });
      if (!req) {
        result('q3-esc2', { id, n, valid: false });
        continue;
      }
      await pty.waitScreen(PROMPT_RE, 10_000);
      await sleep(2500);
      const escT = Date.now();
      pty.key('esc');
      mark(id, 'esc', { n });
      await sleep(75_000);
      const after = readJsonl(paths.agents).filter((r) => r.id === id && r.t1 >= escT);
      const hooksAfter = readJsonl(paths.hooks).filter(
        (r) => (r.sid ?? '').startsWith(id) && r.t >= escT,
      );
      result('q3-esc2', {
        id,
        n,
        valid: true,
        reqT: req.t,
        escT,
        after: after.map((r) => ({
          dt: r.t1 - escT,
          s: `${r.state}/${r.status}/${r.waitingFor ?? ''}`,
        })),
        hooks: hooksAfter.map((r) => ({
          dt: r.t - escT,
          e: r.event,
          nt: r.input?.notification_type,
        })),
      });
    }
    await s.pty.close();
  },

  // Q3c: Stop hook continuation (stop-once), N turns.
  async 'q3-stoponce'() {
    const { id, pty } = await readySession({ label: 'q3once' });
    setPolicy({
      [`Stop@${id}`]: {
        mode: 'stop-once',
        reason: 'Before you stop, reply with the single word AGAIN.',
      },
    });
    try {
      for (let n = 1; n <= N; n++) {
        const since = Date.now();
        await pty.send(`Reply with the single word OK${n}.`);
        const second = await waitLog(
          paths.hooks,
          (r) => r.event === 'Stop' && (r.sid ?? '').startsWith(id) && r.input?.stop_hook_active,
          { since, timeoutMs: 60_000 },
        );
        const left = second && (await leaveWorking(id, second.t, 45_000));
        result('q3-stoponce', {
          id,
          n,
          stop2T: second?.t,
          leftT1: left?.t1,
          state: left?.state,
          status: left?.status,
          last: lastAgents(id),
        });
        await sleep(4000);
      }
      await pty.close();
    } finally {
      clearPolicy(id);
    }
  },

  // Q3d: start grace. N fresh starts, unattached.
  async 'q3-start'() {
    for (let n = 1; n <= N; n++) {
      const s = startBg({ prompt: `Reply with the single word READY${n}.` });
      const ss = await waitHook(s.id, 'SessionStart', { since: s.t0, timeoutMs: 60_000 });
      const ups = await waitHook(s.id, 'UserPromptSubmit', { since: s.t0, timeoutMs: 60_000 });
      const stop = await waitHook(s.id, 'Stop', { since: s.t0, timeoutMs: 90_000 });
      await sleep(5000);
      const ag = (await import('./lib.mjs')).readJsonl(paths.agents).filter((r) => r.id === s.id);
      result('q3-start', {
        id: s.id,
        n,
        bgT0: s.t0,
        bgT1: s.t1,
        sessionStartT: ss?.t,
        promptT: ups?.t,
        stopT: stop?.t,
        agents: ag.map((r) => ({
          t1: r.t1,
          t0: r.t0,
          s: `${r.state}/${r.status ?? ''}/${r.waitingFor ?? ''}`,
        })),
      });
      stopAndRemove(s.id);
    }
  },

  // Q4: PermissionRequest http hook held by the receiver; answer in the PTY.
  async q4() {
    const { id, pty } = await readySession({ label: 'q4' });
    setPolicy({ [`http:PermissionRequest@${id}`]: { mode: 'hold' } });
    try {
      const cases = ['enter', 'enter', 'enter', 'esc', 'esc', 'esc', 'no'];
      for (let n = 0; n < cases.length; n++) {
        const how = cases[n];
        const since = Date.now();
        await pty.send(PERM_CMD(`p${n}`));
        const req = await waitLog(
          paths.http,
          (r) =>
            r.phase === 'in' && r.event === 'PermissionRequest' && (r.sid ?? '').startsWith(id),
          { since, timeoutMs: 60_000 },
        );
        await pty.waitScreen(PROMPT_RE, 30_000);
        await sleep(8000);
        const keyT = Date.now();
        if (how === 'no') {
          // "No" as the last option: move down three times, then Enter
          pty.key('down');
          await sleep(200);
          pty.key('down');
          await sleep(200);
          pty.key('down');
          await sleep(300);
          pty.key('enter');
        } else pty.key(how);
        mark(id, 'answer', { n, how });
        const closed = await waitLog(
          paths.http,
          (r) => (r.phase === 'client-closed' || r.phase === 'socket-closed') && r.id === req?.id,
          { since: keyT - 10, timeoutMs: 30_000 },
        );
        await sleep(15_000);
        result('q4', {
          id,
          n,
          how,
          reqT: req?.t,
          keyT,
          closedT: closed?.t,
          closedPhase: closed?.phase,
        });
      }
      await pty.close();
    } finally {
      clearPolicy(id);
    }
  },

  // Q2 follow-up: answer AskUserQuestion from the PermissionRequest http hook
  // (option 2), attached and unattached.
  async 'q2-answer'() {
    const prompt =
      'Use the AskUserQuestion tool to ask me one question: should the new export format be CSV or JSON? Then reply with the chosen format in one sentence.';
    const { id, pty } = await readySession({ label: 'q2ans' });
    setPolicy({ [`http:PermissionRequest@${id}`]: { mode: 'answer', pick: 2 } });
    const since = Date.now();
    await pty.send(prompt);
    const stop = await waitHook(id, 'Stop', { since, timeoutMs: 90_000 });
    pty.snap('answered');
    await pty.close();
    result('q2-answer', { id, attached: true, last: stop?.input?.last_assistant_message });
    clearPolicy(id);
    // unattached: policy must exist before the request, so key it after start
    const s = startBg({ prompt: 'Reply with the single word READY.' });
    await waitHook(s.id, 'Stop', { since: s.t0, timeoutMs: 90_000 });
    setPolicy({ [`http:PermissionRequest@${s.id}`]: { mode: 'answer', pick: 2 } });
    const pty2 = attach(s.id, `q2ans-u-${s.id}`);
    await sleep(7000);
    const since2 = Date.now();
    await pty2.send(prompt);
    await sleep(1500);
    await pty2.close(); // detach right after sending: the question arrives unattached
    const stop2 = await waitHook(s.id, 'Stop', { since: since2, timeoutMs: 90_000 });
    result('q2-answer', { id: s.id, attached: false, last: stop2?.input?.last_assistant_message });
    clearPolicy(s.id);
  },

  // Q5 follow-up: the same timer without a Bash timeout parameter (default
  // 2 min), then a reasoning-heavy turn at --effort high (deviation from the
  // haiku/low rule, to see whether thinking emits MessageDisplay).
  async q5b() {
    const { id, pty } = await readySession({ settings: 'refresh', label: 'q5b' });
    setPolicy({ [`http:PermissionRequest@${id}`]: { mode: 'allow' } });
    try {
      const since = Date.now();
      await pty.send(
        `Run exactly this shell command with the Bash tool once. Do not pass a timeout parameter and do not run it in the background. Do not change it: node -e "setTimeout(()=>console.log('ORCH_TIMER_DONE'),180000)"`,
      );
      await waitHook(id, 'Stop', { since, timeoutMs: 330_000 });
      await sleep(70_000); // a background task may finish and notify the session
      await pty.close();
      result('q5b', { id, since });
    } finally {
      clearPolicy(id);
    }
    const h = await readySession({ settings: 'refresh', label: 'q5think', effort: 'high' });
    const since2 = Date.now();
    await h.pty.send(
      'Think carefully before answering, without tools: how many ways can 10 identical upload jobs be split across 4 distinct workers so that every worker gets at least one job and no worker gets more than 4? Give only the number.',
    );
    await waitHook(h.id, 'Stop', { since: since2, timeoutMs: 400_000 });
    await sleep(3000);
    await h.pty.close();
    result('q5think', { id: h.id, since: since2 });
  },

  // Q5: a 3-minute tool call and a long model turn, attached. --settings <variant>
  async q5() {
    const settings = String(a.settings ?? 'base');
    const { id, pty } = await readySession({ settings, label: `q5-${settings}` });
    setPolicy({ [`http:PermissionRequest@${id}`]: { mode: 'allow' } });
    try {
      const since = Date.now();
      await pty.send(
        'Run exactly this shell command with the Bash tool once, in the foreground (not in the background), with the Bash timeout parameter set to 300000. Do not change it: node -e "setTimeout(()=>console.log(\'ORCH_TIMER_DONE\'),180000)"',
      );
      await waitHook(id, 'Stop', { since, timeoutMs: 330_000 });
      await sleep(5000);
      const since2 = Date.now();
      await pty.send(
        'Without using any tools, write a detailed story of about 2500 words about a team that ships an upload-fix release. Then stop.',
      );
      await waitHook(id, 'Stop', { since: since2, timeoutMs: 400_000 });
      await sleep(5000);
      await pty.close();
      result('q5', { id, settings, since, since2 });
    } finally {
      clearPolicy(id);
    }
  },
};

if (!scenarios[name]) {
  console.error('scenarios:', Object.keys(scenarios).join(', '));
  process.exit(1);
}
await scenarios[name]();
process.exit(0);
