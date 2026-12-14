// Stops and removes only the background sessions this harness started (logs/started.jsonl).
// Usage: node cleanup.mjs [--dry-run]
import { paths, readJsonl, stopAndRemove } from './lib.mjs';

const ids = [
  ...new Set(
    readJsonl(paths.started)
      .map((r) => r.id)
      .filter(Boolean),
  ),
];
for (const id of ids) {
  if (process.argv.includes('--dry-run')) console.log('would remove', id);
  else stopAndRemove(id);
}
console.log(`${ids.length} session ids handled`);
