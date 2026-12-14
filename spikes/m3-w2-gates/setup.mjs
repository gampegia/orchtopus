// Creates the scratch test project (git repo `acme-app` with one project skill)
// and one settings file per hook mode. Usage: node setup.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_DIR, ensureDir, fwd, paths, writeJson } from './lib.mjs';

const git = (...a) => execFileSync('git', a, { cwd: paths.repo, stdio: 'pipe' });
if (!existsSync(join(paths.repo, '.git'))) {
  ensureDir(join(paths.repo, '.claude', 'skills', 'acme-skill'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Acme Dev');
  git('config', 'user.email', 'dev@acme.invalid');
  writeFileSync(join(paths.repo, 'README.md'), '# acme-app\n\nThrowaway project for a spike.\n');
  writeFileSync(
    join(paths.repo, '.claude', 'skills', 'acme-skill', 'SKILL.md'),
    [
      '---',
      'name: acme-skill',
      'description: Acme status check. Use when the user asks for the acme status check.',
      '---',
      '',
      'Do not use any tool. Reply with exactly one line: `ACME-SKILL-OK args=<the arguments>`',
      'where <the arguments> is: $ARGUMENTS',
      '',
    ].join('\n'),
  );
  git('add', '.');
  git('commit', '-q', '-m', 'Initial commit');
}

const node = process.execPath;
const hook = (mode) => ({
  type: 'command',
  command: node,
  args: [fwd(join(HARNESS_DIR, 'hook.mjs')), '--root', fwd(paths.root), '--mode', mode],
});
const EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'UserPromptExpansion',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'PermissionDenied',
  'Notification',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'StopFailure',
  'SessionEnd',
];
for (const mode of ['log', 'gate-allow', 'gate-deny', 'stop-once']) {
  writeJson(join(paths.settings, `${mode}.json`), {
    worktree: { bgIsolation: 'none' },
    // The skill runs without a permission prompt; Bash stays at the manual-mode default.
    permissions: { allow: ['Skill'] },
    hooks: Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [hook(mode)] }]])),
  });
}
console.log(`scratch ready: ${paths.root}`);
