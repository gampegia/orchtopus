// S6: S1 against a `claude --bg` session.
// 1. `claude --bg --settings {bgIsolation:none} --model haiku --effort low "<fact>"`.
// 2. Wait until agents --json shows its turn ended (state not working/busy).
// 3. Fork with the side chat flags while it is still running in the background.
// 4. Transcript size/mtime and agents --json state before/after the fork.
// 5. `claude stop <id>` + `claude rm <id>`, then a plain `-p --resume <uuid>`
//    lists the user messages (must not show the side question).
// Output: logs\s6.json
import { join } from 'node:path';
import {
  BASE,
  BG_SETTINGS,
  P,
  SIDE,
  claudeSync,
  listAgents,
  recordStarted,
  runClaude,
  sleep,
  streamFlags,
  summarize,
  transcriptStat,
  writeJson,
} from './lib.mjs';

const start = claudeSync([
  '--bg',
  '--settings',
  BG_SETTINGS,
  ...BASE,
  'Remember this: the secret word is lagoon. Reply with only OK.',
]);
const out = start.stdout + start.stderr;
const id = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(out)?.[1];
recordStarted({ test: 's6', kind: 'bg', id });
const entryOf = () => {
  const l = listAgents();
  return Array.isArray(l) ? l.find((a) => a.id === id) : undefined;
};
let entry;
const states = [];
for (let i = 0; i < 60; i++) {
  await sleep(1500);
  entry = entryOf();
  states.push(entry && `${entry.status}/${entry.state ?? ''}`);
  if (entry?.sessionId && i > 3 && entry.status !== 'busy' && entry.state !== 'working') break;
}
const uuid = entry?.sessionId;
recordStarted({ test: 's6', kind: 'bg', id, sessionId: uuid });
const before = transcriptStat(uuid);
const fork = await runClaude([
  ...streamFlags,
  ...BASE,
  ...SIDE,
  '--resume',
  uuid,
  '--fork-session',
  'Side question: what is the secret word? One word.',
]).done;
const f = summarize(fork.events);
recordStarted({ test: 's6', kind: 'print-fork', sessionId: f.sessionId });
await sleep(1500);
const afterFork = transcriptStat(uuid);
const entryAfter = entryOf();
const stop = claudeSync(['stop', id]);
const rm = claudeSync(['rm', id]);
await sleep(1500);
const check = await runClaude([
  ...streamFlags,
  ...BASE,
  ...SIDE,
  '--resume',
  uuid,
  'List every message I (the user) sent in this conversation so far, verbatim and numbered. Nothing else.',
]).done;
const c = summarize(check.events);
writeJson(join(P.logs, 's6.json'), {
  startStatus: start.status,
  startOut: out.replace(/[0-9a-f]{8}/g, '<id>').slice(0, 400),
  states,
  entryBefore: entry && {
    kind: entry.kind,
    status: entry.status,
    state: entry.state,
    waitingFor: entry.waitingFor,
  },
  transcriptBefore: before,
  fork: {
    answer: f.answer,
    tools: f.initTools,
    newId: f.sessionId !== uuid,
    exit: fork.code,
    stderr: fork.stderr.slice(0, 300),
    usage: f.usage && {
      cc: f.usage.cache_creation_input_tokens,
      cr: f.usage.cache_read_input_tokens,
    },
  },
  transcriptAfterFork: afterFork,
  entryAfter: entryAfter && {
    kind: entryAfter.kind,
    status: entryAfter.status,
    state: entryAfter.state,
  },
  stop: stop.status,
  rm: rm.status,
  check: { answer: c.answer, exit: check.code, sameId: c.sessionId === uuid },
});
console.log(
  JSON.stringify(
    {
      id: Boolean(id),
      states,
      fork: f.answer,
      before,
      afterFork,
      stop: stop.status,
      rm: rm.status,
      check: c.answer,
    },
    null,
    1,
  ),
);
