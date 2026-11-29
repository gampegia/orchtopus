// Starts one auto-mode background session in the scratch test project and
// records its id, so stop.mjs removes only sessions this spike started.
//
// Usage: node start.mjs [--settings clf] [--mode auto] [--name acme-clf] -- "<prompt>"
import { join } from 'node:path';
import { appendJsonl, claude, clfPaths, parseArgs, paths, scrub } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
const flags = [
  '--bg',
  '--settings',
  join(paths.settings, `${a.settings ?? 'clf'}.json`),
  '--model',
  'haiku',
  '--effort',
  'low',
  '--permission-mode',
  String(a.mode ?? 'auto'),
];
if (a.name) flags.push('--name', String(a.name));
const prompt = (a['--'] ?? []).join(' ');
if (prompt) flags.push(prompt);

const res = claude(flags);
const out = res.stdout + res.stderr;
const id = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(out)?.[1];
appendJsonl(clfPaths.started, {
  id,
  argv: ['claude', ...flags].map(scrub),
  status: res.status,
  stdout: scrub(res.stdout),
  stderr: scrub(res.stderr),
});
console.log(scrub(out.trim()));
console.log(JSON.stringify({ id, status: res.status, ms: res.ms }));
