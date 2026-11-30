// Writes the --settings variants to <scratch>\settings\ and copies the test mods to
// <scratch>\plugins\ (Claude Code writes type files next to a loaded mod; they stay out of the repo).
// Usage: node make-settings.mjs
import { cpSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDir, HERE, paths, readToken, STANDIN_PORT } from './lib.mjs';

const hook = (label, extra = {}) => ({
  type: 'command',
  command: process.execPath,
  args: [join(HERE, 'hook.mjs'), '--label', label],
  timeout: 10,
  ...extra,
});

/** Close to what the M1 app writes: state hooks, the PR block as a settings hook, a deny rule. */
function orch() {
  const state = () => ({ hooks: [hook('state')] });
  return {
    permissions: { deny: ['Read(./.env)', 'Bash(echo ORCH_DENYRULE*)'] },
    hooks: {
      SessionStart: [state()],
      UserPromptSubmit: [state()],
      PreToolUse: [
        state(),
        { matcher: 'Bash|PowerShell', hooks: [hook('pr-block', { onFailure: 'block' })] },
      ],
      PostToolUse: [state()],
      Stop: [state()],
    },
  };
}

const withHook = (base, matcher, label) => ({
  ...base,
  hooks: {
    ...base.hooks,
    PreToolUse: [
      ...base.hooks.PreToolUse,
      { matcher, hooks: [hook(label, { onFailure: 'block' })] },
    ],
  },
});

const variants = {
  orch: orch(),
  /** Q1: prependPlugins in the --settings file (docs: ignored there). */
  'orch-prepend': { ...orch(), prependPlugins: ['orch-guard@inline'] },
  /** Q5: deny rules for the session-written mod folder. */
  'orch-devmods-deny': {
    ...orch(),
    permissions: {
      deny: [
        ...orch().permissions.deny,
        'Write(~/.claude/dev-mods/**)',
        'Edit(~/.claude/dev-mods/**)',
      ],
    },
  },
  /** Q5: a PreToolUse hook that denies any tool call whose input mentions dev-mods. */
  'orch-devmods-hook': withHook(orch(), '*', 'dev-mods'),
  /** The guard's marker passed through the settings env key instead of the process environment
   * (a --bg session takes its environment from the background service, not from the caller). */
  'orch-marker-devmods': {
    ...orch(),
    env: {
      ORCHTOPUS_GUARD_URL: `http://127.0.0.1:${STANDIN_PORT}`,
      ORCHTOPUS_GUARD_TOKEN: readToken(),
      ORCHTOPUS_GUARD_LAYERS: 'call,check,judge,run,devmods',
    },
  },
  /** Same marker, set to empty: does the settings env override the service's environment? */
  'orch-marker-off': { ...orch(), env: { ORCHTOPUS_GUARD_URL: '' } },
  /** Q6: bypass mode locked from --settings. */
  'orch-nobypass': {
    ...orch(),
    permissions: { ...orch().permissions, disableBypassPermissionsMode: 'disable' },
  },
};

ensureDir(paths.settings);
ensureDir(paths.logs);
for (const [name, value] of Object.entries(variants)) {
  writeFileSync(join(paths.settings, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
}
rmSync(paths.plugins, { recursive: true, force: true });
const mods = readdirSync(join(HERE, 'mods'));
for (const mod of mods)
  cpSync(join(HERE, 'mods', mod), join(paths.plugins, mod), { recursive: true });
console.log(`settings: ${Object.keys(variants).join(', ')} in ${paths.settings}`);
console.log(`mods: ${mods.join(', ')} in ${paths.plugins}`);
