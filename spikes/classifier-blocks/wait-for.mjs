// Waits until the hook log has an event for a session, or a timeout passes.
//
// Usage: node wait-for.mjs --session <uuid prefix or short id> [--event Stop] [--after <iso>] [--timeout 120]
// A short id (8 hex) is resolved to the session uuid through `claude agents --json`.
import { claude, clfPaths, parseArgs, paths, readJsonl, sleep } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
const event = String(a.event ?? 'Stop');
const after = String(a.after ?? new Date().toISOString());
const deadline = Date.now() + Number(a.timeout ?? 120) * 1000;
let session = String(a.session ?? '');
if (/^[0-9a-f]{8}$/.test(session)) {
  const res = claude(['agents', '--json', '--all', '--cwd', paths.repo]);
  try {
    const hit = JSON.parse(res.stdout).find((s) => s.id === session);
    if (hit?.sessionId) session = hit.sessionId;
  } catch {
    /* keep the prefix */
  }
}
while (Date.now() < deadline) {
  const hit = readJsonl(clfPaths.hookLog).find(
    (r) =>
      r.event === event && r.ts > after && String(r.input?.session_id ?? '').startsWith(session),
  );
  if (hit) {
    console.log(`${event} at ${hit.ts}`);
    process.exit(0);
  }
  await sleep(1000);
}
console.log(`timeout waiting for ${event}`);
process.exit(1);
