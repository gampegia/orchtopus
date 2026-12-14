// Accepts the workspace trust dialog once for the scratch test project, so
// `claude --bg` runs there with hooks (writes hasTrustDialogAccepted for that
// path into ~/.claude.json, nothing else). Prints the screen it answered.
import { createRequire } from 'node:module';
import { Screen } from '../m1-claude-code/lib/screen.mjs';
import { claudeExe, cleanEnv, paths, sleep } from './lib.mjs';

const pty = createRequire(import.meta.url)('node-pty');
const screen = new Screen(120, 40);
const p = pty.spawn(claudeExe(), ['--model', 'haiku'], {
  name: 'xterm-256color',
  cols: 120,
  rows: 40,
  cwd: paths.repo,
  env: cleanEnv(),
  useConpty: true,
});
p.onData((d) => screen.write(d));
const deadline = Date.now() + 30_000;
let answered = false;
while (Date.now() < deadline) {
  const text = screen.text();
  if (/trust this folder[\s\S]*Enter to confirm/i.test(text)) {
    // The dialog's default is "No, exit": move down to "Yes", then confirm.
    await sleep(1000);
    p.write('\x1b[B');
    await sleep(600);
    console.log(screen.text());
    p.write('\r');
    answered = true;
    break;
  }
  if (/\? for shortcuts|bypass|mode on/i.test(text)) break;
  await sleep(200);
}
await sleep(3000);
console.log(answered ? 'trust accepted' : 'no trust dialog seen');
console.log(screen.text().split('\n').slice(-12).join('\n'));
p.kill();
process.exit(0);
