// Q4: runs `claude plugin validate <mod> --json` on every test mod and prints, per hook, its
// pattern, isGate and hasCatch, plus the gatingHooks list. Full JSON goes to <scratch>\logs\validate\.
// Usage: node validate.mjs
import { spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeExe, ensureDir, HERE, paths } from './lib.mjs';

const dir = ensureDir(join(paths.logs, 'validate'));
for (const mod of readdirSync(join(HERE, 'mods'))) {
  const res = spawnSync(claudeExe(), ['plugin', 'validate', join(HERE, 'mods', mod), '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  writeFileSync(join(dir, `${mod}.json`), res.stdout ?? '');
  let j;
  try {
    j = JSON.parse(res.stdout);
  } catch {
    console.log(
      `${mod}: exit ${String(res.status)}, no JSON: ${(res.stdout + res.stderr).slice(0, 300)}`,
    );
    continue;
  }
  const hooks = [];
  const gating = [];
  for (const c of j.contents ?? []) {
    for (const m of c.modules ?? []) {
      for (const h of m.hooks ?? [])
        hooks.push(`${h.pattern} isGate=${h.isGate} hasCatch=${h.hasCatch}`);
    }
    for (const g of c.gatingHooks ?? []) gating.push(g.pattern ?? JSON.stringify(g));
  }
  console.log(`${mod}: exit ${String(res.status)} success=${j.success}`);
  for (const h of hooks) console.log(`  ${h}`);
  console.log(`  gatingHooks: ${gating.join(', ') || 'none'}`);
}
