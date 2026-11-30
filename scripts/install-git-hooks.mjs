// Installs the pre-push privacy gate for the repository the command runs in.
//
// Copies scripts/git-hooks/pre-push to <git-common-dir>/orchtopus-hooks/pre-push and
// points the local core.hooksPath at that absolute folder. The common dir is shared by
// every worktree, so a branch that lacks the script (or edits it) is still gated by the
// installed copy until someone installs again.
//
// Usage: node scripts/install-git-hooks.mjs [--skip-in-ci]
//   --skip-in-ci  do nothing when the CI environment variable is set (used by `prepare`).

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (process.argv.includes('--skip-in-ci') && process.env.CI) {
  console.log('Skipping the git hook install in CI.');
  process.exit(0);
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

let commonDir;
try {
  commonDir = git('rev-parse', '--path-format=absolute', '--git-common-dir');
} catch (error) {
  const text = String(error.stderr ?? error.message);
  if (/not a git repository/i.test(text)) {
    console.log('Not a git repository, so there is nothing to install the hook into.');
    process.exit(0);
  }
  console.error(
    `git rev-parse failed: ${text.trim()}\nCheck that git is installed and on PATH, then run \`npm run hooks:install\` again.`,
  );
  process.exit(1);
}

const source = join(import.meta.dirname, 'git-hooks', 'pre-push');
const targetDir = join(commonDir, 'orchtopus-hooks');
const target = join(targetDir, 'pre-push');

// Git runs the hook with sh, which fails on CRLF, so the copy is always LF.
const script = readFileSync(source, 'utf8').replace(/\r\n/g, '\n');
mkdirSync(targetDir, { recursive: true });
writeFileSync(target, script);
chmodSync(target, 0o755);

const hooksPath = targetDir.replace(/\\/g, '/');
git('config', '--local', 'core.hooksPath', hooksPath);

console.log(`Installed the pre-push gate in ${hooksPath}.`);
