// K5: AskUserQuestion, hook answer against terminal answer. Interactive session, default mode.
//   a  the stand-in answers option 2 after 8 s (PermissionRequest, updatedInput.answers); nobody types
//   b  the stand-in answers option 2 after 25 s; the terminal picks option 1 at 3 s after the dialog shows
// Records the model's final text, the screen at several points, and whether the question appears twice.
// Usage: node k5-ask-question.mjs --run a|b
import { join } from 'node:path';
import {
  BASE_ARGS,
  appendJsonl,
  assertLocalRemotes,
  kdir,
  parseArgs,
  readLines,
  rmSync,
  sleep,
  standInHook,
  startPty,
  until,
  writeSettings,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const run = String(a.run ?? 'a');
assertLocalRemotes();
const dir = join(kdir('k5'), run);
rmSync(dir, { recursive: true, force: true });
kdir(`k5/${run}`);
const delay = run === 'a' ? 8000 : 25000;
const settings = writeSettings(join(dir, 'settings.json'), {
  hooks: {
    PermissionRequest: [
      {
        matcher: 'AskUserQuestion',
        hooks: [
          standInHook('answer', dir, `k5-${run}`, {}, [
            '--ask-choose',
            '2',
            '--delay',
            String(delay),
          ]),
        ],
      },
    ],
  },
});
const prompt =
  'Ask me with the AskUserQuestion tool whether I prefer red or blue, then reply with the word I chose.';
const pty = startPty({
  name: `k5-${run}`,
  args: [
    ...BASE_ARGS,
    '--permission-mode',
    'default',
    '--settings',
    settings,
    '--debug-file',
    join(dir, 'debug.log'),
    prompt,
  ],
});
const out = { run, delayMs: delay };
const ev = () => readLines(join(dir, 'events.jsonl'));
try {
  const hookStart = await until(
    () => ev().find((e) => e.event === 'PermissionRequest' && !e.answered)?.at,
    90_000,
    200,
  );
  out.hookStarted = Boolean(hookStart);
  if (hookStart) {
    await sleep(2500);
    out.screenQuestion = pty.snap('question');
    if (run === 'b') {
      // 3 s after the dialog is up: pick option 1 in the terminal.
      await sleep(500);
      out.terminalKeyAt = pty.key('enter');
      out.terminalKey = 'Enter on the pre-selected option 1';
      await sleep(3000);
      out.screenAfterTerminal = pty.snap('after-terminal');
    } else {
      await sleep(Math.max(0, hookStart + delay + 3000 - Date.now()));
      out.screenAfterHook = pty.snap('after-hook');
    }
    // wait for the model's answer
    await sleep(run === 'b' ? 25000 : 8000);
    out.screenFinal = pty.snap('final');
  }
} finally {
  await pty.close();
}
const screen = out.screenFinal ?? '';
out.questionCountOnFinalScreen = (screen.match(/red or blue/gi) ?? []).length;
out.events = ev().map((e) =>
  e.answered ? `answered@${e.at - (ev()[0]?.at ?? 0)}ms` : `${e.event}@0`,
);
appendJsonl(join(dir, '..', 'results.jsonl'), out);
console.log(
  JSON.stringify(
    {
      ...out,
      screenQuestion: undefined,
      screenAfterTerminal: undefined,
      screenAfterHook: undefined,
      screenFinal: undefined,
    },
    null,
    2,
  ),
);
for (const k of ['screenQuestion', 'screenAfterTerminal', 'screenAfterHook', 'screenFinal'])
  if (out[k]) console.log(`--- ${k} ---\n${out[k]}`);
