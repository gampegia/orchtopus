// Stops and removes only the background sessions this harness started
// (logs/started.jsonl). Usage: node cleanup.mjs [--dry-run]
import { claude, parseArgs, startedIds } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
for (const id of startedIds()) {
  if (a['dry-run']) {
    console.log('would remove', id);
    continue;
  }
  const s = claude(['stop', id]);
  const r = claude(['rm', id]);
  console.log(id, 'stop', s.status, 'rm', r.status, (r.stderr || '').trim().slice(0, 120));
}
