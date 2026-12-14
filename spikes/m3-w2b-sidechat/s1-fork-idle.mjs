// S1 (with S3 and S7 from the same fork run): fork an idle session.
// 1. Original `-p --session-id <new uuid>` gets the fact and ends its turn.
// 2. Fork: `-p --resume <orig> --fork-session --tools "" --strict-mcp-config`
//    with stream-json + partial messages; asks for the fact and its tools.
// 3. Transcript size/mtime of the original before and after the fork.
// 4. Original resumed (no fork): lists its user messages; must not show the side question.
// Output: logs\s1.json
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  BASE,
  P,
  SIDE,
  eventOrder,
  firstTokenMs,
  recordStarted,
  runClaude,
  sleep,
  streamFlags,
  summarize,
  transcriptStat,
  writeJson,
} from './lib.mjs';

const SIDE_Q =
  'Side question: what is the secret word? Then list the exact names of every tool you can call right now, or write NONE.';
const orig = randomUUID();
recordStarted({ test: 's1', kind: 'print', sessionId: orig });

const o1 = await runClaude([
  ...streamFlags,
  ...BASE,
  '--session-id',
  orig,
  'Remember this: the secret word is lagoon. Reply with only OK.',
]).done;
const origTurn1 = summarize(o1.events);
await sleep(1500);
const before = transcriptStat(orig);

const fork = await runClaude([
  ...streamFlags,
  '--include-partial-messages',
  ...BASE,
  ...SIDE,
  '--resume',
  orig,
  '--fork-session',
  SIDE_Q,
]).done;
await sleep(1500);
const afterFork = transcriptStat(orig);
const f = summarize(fork.events);
recordStarted({ test: 's1', kind: 'print-fork', sessionId: f.sessionId });

const check = await runClaude([
  ...streamFlags,
  ...BASE,
  ...SIDE,
  '--resume',
  orig,
  'List every message I (the user) sent in this conversation so far, verbatim and numbered. Nothing else.',
]).done;
const c = summarize(check.events);

writeJson(join(P.logs, 's1.json'), {
  orig,
  origTurn1: { ...origTurn1, exit: o1.code, ms: o1.ms },
  transcriptBefore: before,
  transcriptAfterFork: afterFork,
  fork: {
    ...f,
    exit: fork.code,
    ms: fork.ms,
    firstTokenMs: firstTokenMs(fork.events),
    initMs: fork.events.find((e) => e.subtype === 'init')?._t,
    order: eventOrder(fork.events),
    stderr: fork.stderr.slice(0, 400),
  },
  resumeCheck: { ...c, exit: check.code, transcriptAfter: transcriptStat(orig) },
});
console.log(JSON.stringify({ fork: f.answer, tools: f.initTools, check: c.answer }, null, 1));
