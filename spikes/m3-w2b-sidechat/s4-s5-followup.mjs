// S4: second question in the same side chat (resume the FORK from S1 by its id,
//     no --fork-session). Keeps side history? Stays tool-less? Same id?
// S5: a fork with --no-session-persistence from the S1 original. Does it leave
//     a session behind (transcript file by name, `agents --json` before/during/
//     after, and a resume attempt of its id)?
// Output: logs\s4.json, logs\s5.json
import { join } from 'node:path';
import {
  BASE,
  P,
  SIDE,
  listAgents,
  readJsonl,
  recordStarted,
  runClaude,
  sleep,
  streamFlags,
  summarize,
  transcriptStat,
  writeJson,
} from './lib.mjs';
import { readFileSync } from 'node:fs';

const s1 = JSON.parse(readFileSync(join(P.logs, 's1.json'), 'utf8'));
const origBefore = transcriptStat(s1.orig);
const forkBefore = transcriptStat(s1.fork.sessionId);

// S4
const r4 = await runClaude([
  ...streamFlags,
  ...BASE,
  ...SIDE,
  '--resume',
  s1.fork.sessionId,
  'Follow-up: quote my previous side question word for word, then say whether you can call any tool now (yes or no).',
]).done;
const s4 = summarize(r4.events);
await sleep(1500);
writeJson(join(P.logs, 's4.json'), {
  ...s4,
  sameIdAsFork: s4.sessionId === s1.fork.sessionId,
  exit: r4.code,
  forkTranscriptBefore: forkBefore,
  forkTranscriptAfter: transcriptStat(s1.fork.sessionId),
  origTranscriptBefore: origBefore,
  origTranscriptAfter: transcriptStat(s1.orig),
});
console.log(
  'S4',
  JSON.stringify({
    answer: s4.answer,
    tools: s4.initTools,
    same: s4.sessionId === s1.fork.sessionId,
  }),
);

// S5
const agentsBefore = listAgents();
let agentsDuring;
const run = runClaude(
  [
    ...streamFlags,
    ...BASE,
    ...SIDE,
    '--no-session-persistence',
    '--resume',
    s1.orig,
    '--fork-session',
    'Side question: what is the secret word? One word.',
  ],
  {
    onEvent: (e) => {
      if (e.type === 'system' && e.subtype === 'init' && !agentsDuring) agentsDuring = 'pending';
    },
  },
);
// Poll agents --json while it runs.
const polls = [];
while (run.child.exitCode === null) {
  const l = listAgents();
  polls.push(
    Array.isArray(l) ? l.map((a) => ({ kind: a.kind, status: a.status, sid: a.sessionId })) : l,
  );
  await sleep(1500);
}
const r5 = await run.done;
const s5 = summarize(r5.events);
recordStarted({ test: 's5', kind: 'print-fork-nopersist', sessionId: s5.sessionId });
await sleep(1500);
const agentsAfter = listAgents();
const resumeTry = await runClaude([
  ...streamFlags,
  ...BASE,
  ...SIDE,
  '--resume',
  s5.sessionId,
  'Reply OK.',
]).done;
const mark = (list) =>
  Array.isArray(list)
    ? list.map((a) => ({
        kind: a.kind,
        status: a.status,
        isNoPersistFork: a.sessionId === s5.sessionId,
      }))
    : list;
writeJson(join(P.logs, 's5.json'), {
  answer: s5.answer,
  sessionIdPresent: Boolean(s5.sessionId),
  newId: s5.sessionId !== s1.orig,
  tools: s5.initTools,
  exit: r5.code,
  transcriptOfFork: transcriptStat(s5.sessionId),
  agentsBefore: mark(agentsBefore),
  agentsDuring: polls.map((p) =>
    Array.isArray(p)
      ? p.map((a) => ({ kind: a.kind, status: a.status, isNoPersistFork: a.sid === s5.sessionId }))
      : p,
  ),
  agentsAfter: mark(agentsAfter),
  resumeAttempt: {
    exit: resumeTry.code,
    result: summarize(resumeTry.events).resultSubtype,
    stderr: resumeTry.stderr.slice(0, 300),
    stdoutTail: resumeTry.text.slice(-300),
  },
  started: readJsonl(P.started).length,
});
console.log(
  'S5',
  JSON.stringify({
    answer: s5.answer,
    file: transcriptStat(s5.sessionId),
    resumeExit: resumeTry.code,
  }),
);
