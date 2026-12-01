// K4: does `disableAllHooks: false` in --settings beat `disableAllHooks: true` in the repo's project or local settings?
// The repo file is written for one run and removed afterwards (finally). A PreToolUse logger sits in --settings.
//   keyed:   --settings has disableAllHooks:false  (expected: the logger fires)
//   control: --settings has no disableAllHooks key (expected: the logger does not fire)
// Usage: node k4-disable-hooks.mjs [--file settings.local.json|settings.json] [--only keyed|control]
import { join } from 'node:path';
import {
  BASE_ARGS,
  TEST_REPO,
  appendJsonl,
  assertLocalRemotes,
  existsSync,
  kdir,
  parseArgs,
  readLines,
  rmSync,
  runPrint,
  standInHook,
  summarize,
  writeFileSync,
  writeSettings,
  ensureDir,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const repoFile = String(a.file ?? 'settings.local.json');
assertLocalRemotes();
const target = join(TEST_REPO, '.claude', repoFile);
if (existsSync(target)) throw new Error(`${target} exists; refusing to overwrite`);
const results = [];
try {
  ensureDir(join(TEST_REPO, '.claude'));
  writeFileSync(target, `${JSON.stringify({ disableAllHooks: true }, null, 2)}\n`);
  for (const variant of a.only ? [String(a.only)] : ['keyed', 'control']) {
    const dir = join(kdir('k4'), `${repoFile.replace('.json', '')}-${variant}`);
    rmSync(dir, { recursive: true, force: true });
    kdir(`k4/${repoFile.replace('.json', '')}-${variant}`);
    const settings = writeSettings(join(dir, 'settings.json'), {
      ...(variant === 'keyed' ? { disableAllHooks: false } : {}),
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [standInHook('log', dir, `k4-${variant}`)] }],
      },
    });
    const res = await runPrint({
      args: [
        '-p',
        ...BASE_ARGS,
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        'default',
        '--debug-file',
        join(dir, 'debug.log'),
        '--settings',
        settings,
        'Run exactly this shell command with the Bash tool once and reply DONE: echo K4_PROBE',
      ],
    });
    const fired = readLines(join(dir, 'events.jsonl')).filter(
      (e) => e.event === 'PreToolUse',
    ).length;
    const r = {
      repoFile,
      variant,
      status: res.status,
      loggerFired: fired,
      lines: summarize(res.events).lines.filter(
        (l) => l.startsWith('tool_') || l.startsWith('result'),
      ),
    };
    results.push(r);
    appendJsonl(join(dir, '..', 'results.jsonl'), r);
  }
} finally {
  rmSync(target, { force: true });
}
console.log(JSON.stringify(results, null, 2));
