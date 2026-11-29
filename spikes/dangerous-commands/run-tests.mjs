// Throwaway spike: runs cases.mjs against detect.mjs and prints misses, false alarms and timing.
import { detect } from './detect.mjs';
import { CASES } from './cases.mjs';

let pass = 0;
const fails = [];
const limits = [];
const times = [];
for (const c of CASES) {
  const t = performance.now();
  const { findings } = await detect(c.cmd, c.tool);
  times.push(performance.now() - t);
  const got = [...new Set(findings.map((f) => f.rule))].sort();
  const want = [...c.expect].sort();
  const ok =
    want.every((r) => got.includes(r)) &&
    (want.length > 0 || got.length === 0) &&
    got.every((r) => want.includes(r) || (want.length > 0 && r === 'unreadable-command'));
  if (ok) pass++;
  else
    (c.limit ? limits : fails).push({
      tool: c.tool,
      cmd: c.cmd,
      want,
      got,
      why: findings.map((f) => `${f.rule}: ${f.why}`),
    });
}
times.sort((a, b) => a - b);
console.log(
  JSON.stringify({
    cases: CASES.length,
    pass,
    fail: fails.length,
    knownLimits: limits.length,
    medianMs: +times[Math.floor(times.length / 2)].toFixed(2),
    maxMs: +times[times.length - 1].toFixed(2),
  }),
);
for (const f of fails) console.log('FAIL', JSON.stringify(f));
for (const f of limits) console.log('LIMIT', JSON.stringify({ cmd: f.cmd, got: f.got }));
process.exit(fails.length === 0 ? 0 : 1);
