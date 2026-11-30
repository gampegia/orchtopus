// Status line command: logs each run with a millisecond time, prints one line.
// Usage in settings: node statusline.mjs --root <scratch root>
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const t = Date.now();
const root = process.argv[process.argv.indexOf('--root') + 1];
mkdirSync(join(root, 'logs'), { recursive: true });
const raw = readFileSync(0, 'utf8');
let input;
try {
  input = JSON.parse(raw);
} catch {
  input = { unparsed: raw };
}
appendFileSync(
  join(root, 'logs', 'statusline.jsonl'),
  JSON.stringify({ t, src: 'status', sid: input.session_id, input }) + '\n',
);
process.stdout.write(`spike ${input.model?.display_name ?? ''}`);
