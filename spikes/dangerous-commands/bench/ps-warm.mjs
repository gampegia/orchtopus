import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const exe = process.argv[2] ?? 'pwsh';
const t0 = performance.now();
const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-File', 'bench/ps-ast-server.ps1']);
const rl = createInterface({ input: child.stdout });
const it = rl[Symbol.asyncIterator]();
const ask = async (c) => {
  child.stdin.write(JSON.stringify(c) + '\n');
  return (await it.next()).value;
};
const first = await ask('git push --force');
const tFirst = performance.now() - t0;
const times = [];
for (let i = 0; i < 50; i++) {
  const s = performance.now();
  await ask(`Get-ChildItem | Remove-Item -Recurse -Force; git push -f origin b${i}`);
  times.push(performance.now() - s);
}
times.sort((a, b) => a - b);
console.log(
  JSON.stringify({
    exe,
    first,
    startPlusFirstMs: +tFirst.toFixed(0),
    medianMs: +times[25].toFixed(2),
    p95Ms: +times[47].toFixed(2),
  }),
);
child.stdin.end();
process.exit(0);
