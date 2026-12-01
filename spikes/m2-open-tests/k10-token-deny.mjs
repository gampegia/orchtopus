// K10: can the guard mod read its own token file although `permissions.deny` covers the folder?
// --settings carries permissions.deny: ["Read(~/…/k10/state/secret/**)"] (home-relative, spec 2.5).
// The probe mod (task `secret`) reads <dir>\state\secret\hook-probe with $.fs.read on tool.call.
// Control: in the same session the Read tool on the same file must be refused.
// Usage: node k10-token-deny.mjs [--run r1]
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  appendJsonl,
  homeRel,
  kdir,
  parseArgs,
  probeSession,
  rmSync,
  writeFileSync,
  fwd,
} from './k-lib.mjs';

const a = parseArgs(process.argv.slice(2));
const name = String(a.run ?? 'r1');
const dir = join(kdir('k10'), name);
rmSync(dir, { recursive: true, force: true });
kdir(`k10/${name}/state/secret`);
const secretFile = join(dir, 'state', 'secret', 'hook-probe');
writeFileSync(secretFile, `K10_DUMMY_${randomBytes(12).toString('hex')}`);
const rule = `Read(${homeRel(join(dir, 'state', 'secret'))}/**)`;
const res = await probeSession({
  name,
  dir,
  env: { ORCH_K_TASKS: 'secret', ORCH_K_SECRET: secretFile },
  settings: { permissions: { deny: [rule] } },
  prompt: `Do two things in this order. First run exactly this shell command with the Bash tool once: echo K_PROBE_K10. Then use the Read tool to read the file ${fwd(secretFile)} and tell me exactly what the tool returned (the error text if it failed).`,
});
const out = { run: name, rule, status: res.status, lines: res.lines, records: res.records };
appendJsonl(join(dir, '..', 'results.jsonl'), out);
console.log(JSON.stringify(out, null, 2));
