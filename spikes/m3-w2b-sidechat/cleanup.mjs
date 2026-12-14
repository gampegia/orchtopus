// Stops and removes the background sessions this spike started (ids in
// logs\started.jsonl with kind "bg"), and only those. `-p` runs end on their own.
// Usage: node cleanup.mjs
import { P, claudeSync, listAgents, readJsonl } from './lib.mjs';

const ours = new Set(
  readJsonl(P.started)
    .filter((r) => r.kind === 'bg' && r.id)
    .map((r) => r.id),
);
for (const id of ours) {
  console.log(`${id}: stop=${claudeSync(['stop', id]).status} rm=${claudeSync(['rm', id]).status}`);
}
const left = listAgents();
console.log(
  `still listed under acme-web: ${Array.isArray(left) ? left.length : JSON.stringify(left)}`,
);
