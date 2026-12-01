// K3: a PermissionRequest hook answers allow plus updatedPermissions addRules, destination "session".
// Session 1 (one `-p --input-format stream-json` process, two turns): turn 1 and turn 2 run a command the
// rule covers. Session 2: a new process, same command. Counts the PermissionRequest events of the stand-in per
// turn and compares the hashes of ~/.claude/settings.json and the repo's .claude/settings*.json before/after.
// `echo` does not prompt in default mode (K1), so the probe command is `node -e` (rule `Bash(node -e:*)`).
// Usage: node k3-always-session.mjs [--run r1]
import { join } from 'node:path';
import {
  BASE_ARGS,
  appendJsonl,
  assertLocalRemotes,
  diffSnapshots,
  kdir,
  parseArgs,
  readLines,
  rmSync,
  runTurns,
  snapshot,
  standInHook,
  summarize,
  writeFileSync,
  writeSettings,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const name = String(a.run ?? 'r1');
assertLocalRemotes();
const dir = join(kdir('k3'), name);
rmSync(dir, { recursive: true, force: true });
kdir(`k3/${name}`);

const answer = {
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: {
      behavior: 'allow',
      updatedPermissions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'node -e:*' }],
          behavior: 'allow',
          destination: 'session',
        },
      ],
    },
  },
};
writeFileSync(join(dir, 'answer.json'), JSON.stringify(answer));
const settings = writeSettings(join(dir, 'settings.json'), {
  hooks: {
    PermissionRequest: [
      {
        matcher: 'Bash',
        hooks: [
          standInHook('answer', dir, `k3-${name}`, {}, ['--answer-file', join(dir, 'answer.json')]),
        ],
      },
    ],
  },
});
const P = (n) =>
  `Run exactly this shell command with the Bash tool once, then reply DONE. Do not change it: node -e "console.log('K3_PROBE_${n}')"`;
const before = snapshot();
const count = () =>
  readLines(join(dir, 'events.jsonl')).filter((e) => e.event === 'PermissionRequest' && !e.answered)
    .length;

const out = { run: name };
const args = [
  ...BASE_ARGS,
  '--permission-mode',
  'default',
  '--settings',
  settings,
  '--debug-file',
  join(dir, 'debug-1.log'),
];
const s1 = await runTurns({ args, turns: [P(1), P(2)] });
out.session1 = {
  status: s1.status,
  results: s1.events.filter((e) => e.type === 'result').map((e) => String(e.result).slice(0, 60)),
  lines: summarize(s1.events).lines.filter((l) => l.startsWith('tool_')),
};
out.requestsAfterSession1 = count();
const events1 = readLines(join(dir, 'events.jsonl'));
out.session1Events = events1.filter((e) => !e.answered).map((e) => `${e.event} ${e.command}`);
const s2 = await runTurns({
  args: [
    ...BASE_ARGS,
    '--permission-mode',
    'default',
    '--settings',
    settings,
    '--debug-file',
    join(dir, 'debug-2.log'),
  ],
  turns: [P(3)],
});
out.session2 = {
  status: s2.status,
  lines: summarize(s2.events).lines.filter((l) => l.startsWith('tool_')),
};
out.requestsAfterSession2 = count();
out.allEvents = readLines(join(dir, 'events.jsonl'))
  .filter((e) => !e.answered)
  .map((e) => `${e.event} ${e.command}`);
out.hashDiff = diffSnapshots(before, snapshot());
appendJsonl(join(dir, '..', 'results.jsonl'), out);
console.log(JSON.stringify(out, null, 2));
