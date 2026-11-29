// Summary numbers for the findings, from results.jsonl and the raw logs.
// Usage: node analyze.mjs [q1|q3|q4|q5|all]
import { join } from 'node:path';
import { forSession } from './drive.mjs';
import { paths, readJsonl } from './lib.mjs';

const which = process.argv[2] ?? 'all';
const results = readJsonl(join(paths.logs, 'results.jsonl'));
const hooks = readJsonl(paths.hooks);
const agents = readJsonl(paths.agents);
const status = readJsonl(paths.status);
const steps = readJsonl(paths.steps);

const stats = (xs) => {
  const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return 'n=0';
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return `n=${v.length} min=${v[0]} median=${q(0.5)} max=${v.at(-1)} ms`;
};
const of = (id) => (r) => forSession(id)(r);

if (which === 'q1' || which === 'all') {
  console.log('## Q1 Notification events');
  for (const n of hooks.filter((r) => r.event === 'Notification')) {
    const id = n.sid.slice(0, 8);
    // what happened just before: last prompt on screen / PreToolUse / Stop of that session
    const prev = hooks
      .filter(
        (r) =>
          of(id)(r) &&
          r.t < n.t &&
          ['PreToolUse', 'Stop', 'PermissionRequest', 'UserPromptSubmit'].includes(r.event),
      )
      .at(-1);
    const attachedSteps = steps.filter(
      (s) => s.id === id && (s.step === 'attached' || s.step === 'detached') && s.t < n.t,
    );
    const attached = attachedSteps.at(-1)?.step === 'attached';
    console.log(
      id,
      n.input.notification_type,
      JSON.stringify(n.input.message),
      n.input.title ? `title=${JSON.stringify(n.input.title)}` : '',
      `after ${prev?.event}${prev?.input?.tool_name ? ':' + prev.input.tool_name : ''} +${prev ? n.t - prev.t : '?'} ms`,
      attached ? 'attached' : 'unattached',
    );
  }
}

if (which === 'q3' || which === 'all') {
  console.log('\n## Q3a Stop -> agents leaves working (poll end t1; poll start t0)');
  const s = results.filter((r) => r.scenario === 'q3-stop');
  console.log('t1 - Stop', stats(s.map((r) => r.doneT1 - r.stopT)));
  console.log('t0 - Stop', stats(s.map((r) => r.doneT0 - r.stopT)));
  console.log('states', [...new Set(s.map((r) => `${r.state}/${r.status}`))]);

  console.log('\n## Q3b Esc on permission prompt');
  for (const r of results.filter((r) => r.scenario === 'q3-esc'))
    console.log(r.n, JSON.stringify(r.after), 'last', r.last?.state, r.last?.status);

  console.log(
    '\n## Q3b validated (q3-esc2): first agents change after Esc, hooks in the next 75 s',
  );
  const e2 = results.filter((r) => r.scenario === 'q3-esc2' && r.valid);
  for (const r of e2)
    console.log(r.n, r.id, JSON.stringify(r.after), 'hooks', JSON.stringify(r.hooks));
  console.log(
    'Esc -> working/idle',
    stats(e2.map((r) => r.after.find((x) => x.s.startsWith('working/idle'))?.dt)),
  );

  console.log('\n## Q3c Stop hook continuation');
  for (const r of results.filter((r) => r.scenario === 'q3-stoponce'))
    console.log(
      r.n,
      r.leftT1
        ? `left after ${r.leftT1 - r.stop2T} ms -> ${r.state}/${r.status}`
        : 'never left working within 45 s',
      'last',
      r.last?.state,
      r.last?.status,
    );

  console.log('\n## Q3d start');
  const st = results.filter((r) => r.scenario === 'q3-start');
  for (const r of st) {
    const rel = (t) => (t ? t - r.bgT0 : null);
    console.log(
      r.n,
      r.id,
      `bg returns ${rel(r.bgT1)}`,
      `SessionStart ${rel(r.sessionStartT)}`,
      `UserPromptSubmit ${rel(r.promptT)}`,
      `Stop ${rel(r.stopT)}`,
      r.agents.map((x) => `${x.s}@${x.t1 - r.bgT0}`).join(' '),
    );
  }
  const idleBeforeBusy = st.map((r) => {
    const i = r.agents.findIndex((x) => x.s.startsWith('working/idle'));
    const b = r.agents.findIndex((x) => x.s.startsWith('working/busy'));
    return i >= 0 && b > i ? r.agents[b].t1 - r.agents[i].t1 : null;
  });
  console.log(
    'working/idle before busy, seen in',
    idleBeforeBusy.filter((x) => x !== null).length,
    'of',
    st.length,
    stats(idleBeforeBusy),
  );
  console.log(
    'first agents entry -> first hook',
    stats(st.map((r) => r.sessionStartT - r.agents[0]?.t1)),
  );
  console.log('bg return -> SessionStart', stats(st.map((r) => r.sessionStartT - r.bgT1)));
  console.log(
    'SessionStart -> UserPromptSubmit',
    stats(st.map((r) => r.promptT - r.sessionStartT)),
  );
  const polls = readJsonl(join(paths.logs, 'polls.jsonl')).map((r) => r.t1 - r.t0);
  console.log(
    'agents poll duration, polls with a change',
    stats(agents.filter((r) => r.t0).map((r) => r.t1 - r.t0)),
  );
  console.log(
    'agents poll duration, every poll (polls.jsonl)',
    stats(polls),
    '>2 s:',
    polls.filter((x) => x > 2000).length,
  );
}

if (which === 'q4' || which === 'all') {
  console.log('\n## Q4 PermissionRequest held, answered in PTY');
  for (const r of results.filter((r) => r.scenario === 'q4')) {
    const after = hooks
      .filter((h) => of(r.id)(h) && h.t >= r.keyT && h.t <= r.keyT + 15_000)
      .map(
        (h) =>
          `${h.event}${h.input?.notification_type ? ':' + h.input.notification_type : ''}@${h.t - r.keyT}`,
      );
    const ag = agents
      .filter((x) => x.id === r.id && x.t1 >= r.keyT && x.t1 <= r.keyT + 15_000)
      .map((x) => `${x.state}/${x.status}@${x.t1 - r.keyT}`);
    console.log(
      r.n,
      r.how,
      `held ${r.keyT - r.reqT} ms`,
      `${r.closedPhase ?? 'no close'} +${r.closedT ? r.closedT - r.keyT : '-'} ms after key`,
      after.join(' '),
      '| agents',
      ag.join(' '),
    );
  }
}

if (which === 'q5' || which === 'all') {
  console.log('\n## Q5 long waits');
  for (const r of results.filter((r) => r.scenario === 'q5')) {
    for (const [label, from, to] of [
      ['tool', r.since, r.since2],
      ['text', r.since2, r.since2 + 600_000],
    ]) {
      const ev = [
        ...hooks.filter(of(r.id)),
        ...status.filter(of(r.id)).map((s) => ({ ...s, event: 'status' })),
      ]
        .filter((h) => h.t >= from && h.t < to)
        .sort((x, y) => x.t - y.t);
      let maxGap = 0;
      let gapAt = null;
      for (let i = 1; i < ev.length; i++) {
        const g = ev[i].t - ev[i - 1].t;
        if (g > maxGap) {
          maxGap = g;
          gapAt = `${ev[i - 1].event} -> ${ev[i].event}`;
        }
      }
      const counts = {};
      for (const e of ev) counts[e.event] = (counts[e.event] ?? 0) + 1;
      const hookOnly = ev.filter((e) => e.event !== 'status');
      let maxHookGap = 0;
      for (let i = 1; i < hookOnly.length; i++)
        maxHookGap = Math.max(maxHookGap, hookOnly[i].t - hookOnly[i - 1].t);
      console.log(
        r.settings,
        label,
        JSON.stringify(counts),
        `max gap any ${maxGap} ms (${gapAt})`,
        `max gap hooks only ${maxHookGap} ms`,
      );
    }
  }
}
