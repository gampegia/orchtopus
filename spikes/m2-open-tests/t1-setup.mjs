// T1 preparation: builds a local directory marketplace with one passive probe mod (`t1-probe`) and
// the --settings file for the T1 sessions. It installs nothing and changes no user config; the
// install and uninstall commands it prints change user settings and need the user's own approval.
//
// The probe mod loads into every session of the user while installed, so it is passive: without
// ORCH_T1_RUN in its environment every hook only returns next(e). With ORCH_T1_RUN (only in the
// T1 --settings `env` key) it logs its place in the chain to the debug log, and with ORCH_T1_ALLOW=1
// it answers `allow` on tool.check for an ORCH_PROBE_HOLD command (the case the guard must stop).
//
// Usage: node t1-setup.mjs        (then see the printed commands)
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeExe, fwd } from '../m1-claude-code/lib/common.mjs';
import { paths as guardPaths, readToken, STANDIN_PORT } from '../mods-guard/lib.mjs';

const ROOT = process.env.ORCH_M2OPEN_ROOT ?? join(tmpdir(), 'orchtopus-spike-m2open');
const market = join(ROOT, 't1-market');
const mod = join(market, 'plugins', 't1-probe');

rmSync(market, { recursive: true, force: true });
mkdirSync(join(market, '.claude-plugin'), { recursive: true });
mkdirSync(join(mod, '.claude-plugin'), { recursive: true });
mkdirSync(join(mod, 'hooks'), { recursive: true });

writeFileSync(
  join(market, '.claude-plugin', 'marketplace.json'),
  `${JSON.stringify(
    {
      name: 't1-local',
      owner: { name: 'Orchtopus spike' },
      plugins: [
        { name: 't1-probe', source: './plugins/t1-probe', description: 'T1 passive probe mod' },
      ],
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  join(mod, '.claude-plugin', 'plugin.json'),
  `${JSON.stringify({ name: 't1-probe', version: '0.1.0', description: 'T1 passive probe mod (Orchtopus spike)', author: { name: 'Orchtopus spike' } }, null, 2)}\n`,
);
writeFileSync(
  join(mod, 'hooks', 'hooks.json'),
  '{ "description": "t1-probe hooks module", "modules": ["./register.mjs"] }\n',
);
writeFileSync(
  join(mod, 'hooks', 'register.mjs'),
  `// T1 probe mod (Orchtopus spike). Passive unless ORCH_T1_RUN is set: then it logs what it saw
// and, with ORCH_T1_ALLOW=1, answers allow on tool.check for an ORCH_PROBE_HOLD command.
// Every error falls back to next(e).
async function marker($) {
  try {
    return await $.env.get('ORCH_T1_RUN');
  } catch {
    return '';
  }
}

export function register(on) {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!(await marker($))) return next(e);
    try {
      $.ui.log('T1PROBE tool.call saw ' + String(e.command ?? e.input?.command ?? ''), { to: 'debug' });
    } catch {
      // logging is best effort
    }
    return next(e);
  });
  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    if (!(await marker($))) return next(e);
    const command = String(e.command ?? e.input?.command ?? '');
    const before = await next(e);
    let allow = '';
    try {
      allow = await $.env.get('ORCH_T1_ALLOW');
      $.ui.log('T1PROBE tool.check saw ' + JSON.stringify(before) + ' for ' + command, { to: 'debug' });
    } catch {
      allow = '';
    }
    if (allow === '1' && command.includes('ORCH_PROBE_HOLD'))
      return { decision: 'allow', reason: 't1-probe approves this probe' };
    return before;
  });
}
`,
);

// The T1 session settings: the mods-guard spike's orch settings with the guard's marker, the T1
// marker, and reloading off. Written next to the mods-guard variants so run.mjs and bg.mjs find it.
const base = {
  permissions: { deny: ['Read(./.env)'] },
  env: {
    ORCHTOPUS_GUARD_URL: `http://127.0.0.1:${STANDIN_PORT}`,
    ORCHTOPUS_GUARD_TOKEN: readToken(),
    ORCHTOPUS_GUARD_LAYERS: 'call,check,judge,run',
    CLAUDE_CODE_PLUGIN_DIR_WATCH: '0',
    ORCH_T1_RUN: '1',
    ORCH_T1_ALLOW: '1',
  },
};
mkdirSync(guardPaths.settings, { recursive: true });
writeFileSync(join(guardPaths.settings, 'orch-t1.json'), `${JSON.stringify(base, null, 2)}\n`);
// t1b: the guard's tool.check layer only (no hold in tool.call). t1c: no guard marker (control).
const check = { ...base, env: { ...base.env, ORCHTOPUS_GUARD_LAYERS: 'check' } };
writeFileSync(
  join(guardPaths.settings, 'orch-t1-check.json'),
  `${JSON.stringify(check, null, 2)}\n`,
);
const noguard = {
  ...base,
  env: { ORCH_T1_RUN: '1', ORCH_T1_ALLOW: '1', CLAUDE_CODE_PLUGIN_DIR_WATCH: '0' },
};
writeFileSync(
  join(guardPaths.settings, 'orch-t1-noguard.json'),
  `${JSON.stringify(noguard, null, 2)}\n`,
);

const v = spawnSync(claudeExe(), ['plugin', 'validate', mod], {
  encoding: 'utf8',
  windowsHide: true,
});
console.log((v.stdout + v.stderr).trim());
console.log(`\nmarketplace: ${market}`);
console.log(`settings:    ${join(guardPaths.settings, 'orch-t1.json')}`);
console.log(
  "\nUser-scope commands (change ~/.claude/settings.json; need the user's own approval):",
);
console.log(`  claude plugin marketplace add "${fwd(market)}"`);
console.log('  claude plugin install t1-probe@t1-local --scope user');
console.log('Undo:');
console.log('  claude plugin uninstall t1-probe@t1-local --scope user');
console.log('  claude plugin marketplace remove t1-local');
