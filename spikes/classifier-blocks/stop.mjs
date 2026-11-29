// Stops and removes only the background sessions listed in this spike's
// started.jsonl. Never touches other sessions.
//
// Usage: node stop.mjs [--dry-run]
import { claude, clfPaths, parseArgs, readJsonl } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
const ids = [
  ...new Set(
    readJsonl(clfPaths.started)
      .map((r) => r.id)
      .filter(Boolean),
  ),
];
for (const id of ids) {
  if (a['dry-run']) {
    console.log('would stop and rm', id);
    continue;
  }
  const stop = claude(['stop', id]);
  const rm = claude(['rm', id]);
  console.log(
    id,
    'stop',
    stop.status,
    (stop.stdout + stop.stderr).trim(),
    '| rm',
    rm.status,
    (rm.stdout + rm.stderr).trim(),
  );
}
