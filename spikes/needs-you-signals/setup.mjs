// Creates the scratch test project, the token and the settings variants.
// Usage: node setup.mjs [--reset]
//
// Settings variants (config/settings/<name>.json):
//   base     command hook on every event below, PermissionRequest also as an
//            http hook to receiver.mjs (timeout 600 s), status line
//   refresh  base plus statusLine.refreshInterval 5
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_DIR, PORT, ensureDir, fwd, parseArgs, paths, writeJson } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
if (a.reset) rmSync(paths.repo, { recursive: true, force: true });

const git = (...args) => execFileSync('git', args, { cwd: paths.repo, stdio: 'pipe' });
if (!existsSync(join(paths.repo, '.git'))) {
  ensureDir(paths.repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Acme Dev');
  git('config', 'user.email', 'dev@acme.invalid');
  writeFileSync(join(paths.repo, 'README.md'), '# acme-app\n\nThrowaway project for a spike.\n');
  writeFileSync(join(paths.repo, 'upload-fix.js'), "export const upload = () => 'ok';\n");
  git('add', '.');
  git('commit', '-q', '-m', 'Initial commit');
}
ensureDir(paths.config);
ensureDir(paths.logs);
ensureDir(paths.screens);
if (!existsSync(paths.token)) writeFileSync(paths.token, randomBytes(24).toString('hex'));
if (!existsSync(paths.policy)) writeJson(paths.policy, {});
const token = (await import('node:fs')).readFileSync(paths.token, 'utf8').trim();

const node = process.execPath;
const hook = () => ({
  type: 'command',
  command: node,
  args: [fwd(join(HARNESS_DIR, 'hook.mjs')), '--root', fwd(paths.root)],
});
const EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'PermissionDenied',
  'Notification',
  'MessageDisplay',
  'SubagentStart',
  'SubagentStop',
  'Elicitation',
  'ElicitationResult',
  'Stop',
  'StopFailure',
  'PreCompact',
  'SessionEnd',
];
const hooks = Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [hook()] }]]));
hooks.PermissionRequest = [
  {
    hooks: [
      {
        type: 'http',
        url: `http://127.0.0.1:${PORT}/hook`,
        timeout: 600,
        headers: { Authorization: `Bearer ${token}` },
      },
      hook(),
    ],
  },
];

const base = {
  worktree: { bgIsolation: 'none' },
  statusLine: {
    type: 'command',
    command: `"${fwd(node)}" "${fwd(join(HARNESS_DIR, 'statusline.mjs'))}" --root "${fwd(paths.root)}"`,
  },
  hooks,
};
writeJson(join(paths.settings, 'base.json'), base);
writeJson(join(paths.settings, 'refresh.json'), {
  ...base,
  statusLine: { ...base.statusLine, refreshInterval: 5 },
});
console.log(`scratch ready: ${paths.root}`);
