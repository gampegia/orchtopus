// S1b (extra): the S1 fork once more with `--safe-mode` added, to see whether it
// also drops user hooks and plugins from the side chat (no hook events, tools []).
// Output: logs\s1b.json
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BASE,
  P,
  SIDE,
  eventOrder,
  recordStarted,
  runClaude,
  sleep,
  streamFlags,
  summarize,
  transcriptStat,
  writeJson,
} from './lib.mjs';

const s1 = JSON.parse(readFileSync(join(P.logs, 's1.json'), 'utf8'));
const before = transcriptStat(s1.orig);
const r = await runClaude([
  ...streamFlags,
  ...BASE,
  ...SIDE,
  '--safe-mode',
  '--no-session-persistence',
  '--resume',
  s1.orig,
  '--fork-session',
  'Side question: what is the secret word? One word.',
]).done;
const f = summarize(r.events);
recordStarted({ test: 's1b', kind: 'print-fork-nopersist', sessionId: f.sessionId });
await sleep(1500);
const init = r.events.find((e) => e.subtype === 'init');
writeJson(join(P.logs, 's1b.json'), {
  answer: f.answer,
  exit: r.code,
  stderr: r.stderr.slice(0, 300),
  tools: f.initTools,
  mcp: f.initMcpServers,
  plugins: init?.plugins?.map((p) => p.name ?? p),
  skillsCount: init?.skills?.length,
  order: eventOrder(r.events),
  usage: f.usage && {
    i: f.usage.input_tokens,
    cc: f.usage.cache_creation_input_tokens,
    cr: f.usage.cache_read_input_tokens,
  },
  cost: f.costUsd,
  origBefore: before,
  origAfter: transcriptStat(s1.orig),
});
console.log(readFileSync(join(P.logs, 's1b.json'), 'utf8'));
