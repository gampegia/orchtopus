// S2: fork while the original is mid-turn.
// The original (`-p`, stream-json) gets a fact and a 40 s `node -e` timer.
// When its stream shows the Bash tool_use, wait 4 s, then fork as in S1.
// Afterwards: does the original's turn end normally (result success, DONE)?
// Does its stream show anything after the fork that it would not show anyway?
// Output: logs\s2.json
import { randomUUID } from 'node:crypto';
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

const orig = randomUUID();
recordStarted({ test: 's2', kind: 'print', sessionId: orig });
let toolSeenAt;
let resolveTool;
const toolSeen = new Promise((r) => (resolveTool = r));
const o = runClaude(
  [
    ...streamFlags,
    ...BASE,
    '--allowedTools',
    'Bash(node *)',
    '--session-id',
    orig,
    'The project codename is heron. Run exactly this shell command once, wait for it, then reply with only DONE: node -e "setTimeout(()=>console.log(\'timer-finished\'),40000)"',
  ],
  {
    onEvent: (e) => {
      if (
        !toolSeenAt &&
        e.type === 'assistant' &&
        e.message?.content?.some((b) => b.type === 'tool_use')
      ) {
        toolSeenAt = e._t;
        resolveTool();
      }
    },
  },
);
const raced = await Promise.race([toolSeen.then(() => 'tool'), o.done.then(() => 'ended')]);
let fork;
let transcriptAtFork;
if (raced === 'tool') {
  await sleep(4000);
  transcriptAtFork = transcriptStat(orig);
  fork = await runClaude([
    ...streamFlags,
    ...BASE,
    ...SIDE,
    '--resume',
    orig,
    '--fork-session',
    'Side question: what is the project codename, and what is the status of the last shell command in this conversation (finished, running, interrupted or unknown)? Two short lines.',
  ]).done;
}
const forkEndedWhileOrigRunning = o.child.exitCode === null;
const od = await o.done;
const os = summarize(od.events);
const f = fork ? summarize(fork.events) : null;
if (f) recordStarted({ test: 's2', kind: 'print-fork', sessionId: f.sessionId });
writeJson(join(P.logs, 's2.json'), {
  orig,
  raced,
  toolSeenAtMs: toolSeenAt,
  transcriptAtFork,
  forkEndedWhileOrigRunning,
  fork: f && {
    ...f,
    exit: fork.code,
    ms: fork.ms,
    stderr: fork.stderr.slice(0, 400),
    order: eventOrder(fork.events),
  },
  original: {
    exit: od.code,
    ms: od.ms,
    resultSubtype: os.resultSubtype,
    answer: os.answer,
    numTurns: os.numTurns,
    order: eventOrder(od.events),
    transcriptAfter: transcriptStat(orig),
  },
});
console.log(
  JSON.stringify(
    {
      raced,
      fork: f?.answer,
      forkTools: f?.initTools,
      forkEndedWhileOrigRunning,
      orig: os.answer,
      origSubtype: os.resultSubtype,
    },
    null,
    1,
  ),
);
