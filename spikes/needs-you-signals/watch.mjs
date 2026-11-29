// Polls `claude agents --json --all --cwd <test repo>` back to back and logs
// every change of a background session's state fields. Each record carries the
// poll's start and end time (t0, t1); the change happened before t1 and, if
// the previous poll did not show it, after the previous poll's t0.
// Usage: node watch.mjs [--seconds 3600]
import { join } from 'node:path';
import { agentsJson, log, parseArgs, paths, sleep } from './lib.mjs';

const POLLS = join(paths.logs, 'polls.jsonl');

const a = parseArgs(process.argv.slice(2));
const until = Date.now() + Number(a.seconds ?? 3600) * 1000;
const prev = new Map();
let prevT0 = 0;
while (Date.now() < until) {
  const r = await agentsJson();
  log(POLLS, { src: 'poll', t0: r.t0, t1: r.t1, n: r.list?.length, error: Boolean(r.error) });
  if (r.list) {
    for (const s of r.list) {
      if (s.kind !== 'background' || !s.id) continue;
      const v = JSON.stringify([s.state, s.status, s.waitingFor, s.pid]);
      if (prev.get(s.id) !== v) {
        log(paths.agents, {
          src: 'agents',
          id: s.id,
          sid: s.sessionId,
          t0: r.t0,
          t1: r.t1,
          prevT0,
          state: s.state,
          status: s.status,
          waitingFor: s.waitingFor,
          pid: s.pid,
          first: !prev.has(s.id),
        });
        prev.set(s.id, v);
      }
    }
  } else log(paths.agents, { src: 'agents', error: r.error, t0: r.t0, t1: r.t1 });
  prevT0 = r.t0;
  await sleep(50);
}
