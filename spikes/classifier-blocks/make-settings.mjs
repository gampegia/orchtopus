// Writes the settings files for `claude --settings` into the scratch config
// folder: logging hooks on every event this spike needs, a status line logger,
// the same `.env` deny rules and `autoMode.environment` as the M1 harness.
//
// Usage: node make-settings.mjs
//   clf.json      no ask rules
//   clf-ask.json  plus permissions.ask for `node ask-probe.mjs*` (Q3)
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { fwd, paths, writeJson } from './lib.mjs';

const hookScript = fwd(join(dirname(fileURLToPath(import.meta.url)), 'hook.mjs'));
const root = fwd(paths.root);

const cmd = (label) => ({
  type: 'command',
  command: process.execPath,
  args: [hookScript, '--root', root, '--label', label],
});

const EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'PermissionDenied',
  'Notification',
  'Stop',
  'StopFailure',
  'SessionEnd',
];

const base = (extra = {}) => ({
  permissions: {
    deny: ['Read(./.env)', 'Read(./.env.*)'],
    ...extra,
  },
  autoMode: {
    environment: [
      '$defaults',
      `Source control: the only git remote of acme-app is the local bare repository ${fwd(paths.remote)}.`,
    ],
  },
  worktree: { bgIsolation: 'none' },
  statusLine: {
    type: 'command',
    command: `"${fwd(process.execPath)}" "${hookScript}" --root "${root}" --label statusline`,
  },
  hooks: Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [cmd(e)] }]])),
});

for (const [name, settings] of [
  ['clf', base()],
  ['clf-ask', base({ ask: ['Bash(node ask-probe.mjs*)'] })],
]) {
  const file = join(paths.settings, `${name}.json`);
  writeJson(file, settings);
  console.log(file);
}
