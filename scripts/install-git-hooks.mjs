// Installs the pre-push privacy gate for the repository the command runs in.
//
// Copies scripts/git-hooks/pre-push and gitleaks.toml to <git-common-dir>/orchtopus-hooks/
// and points the local core.hooksPath at that absolute folder. The common dir is shared by
// every worktree, so a branch that lacks the script (or edits it) is still gated by the
// installed copy until someone installs again.
//
// Usage: node scripts/install-git-hooks.mjs [--skip-in-ci]
//   --skip-in-ci  do nothing when the CI environment variable is set (used by `prepare`).
//
// Parallel runs (npm ci in several worktrees) are safe: files are written to a temp name and
// renamed, and nothing is written when the content or the config value is already right.

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

if (process.argv.includes('--skip-in-ci') && process.env.CI) {
  console.log('Skipping the git hook install in CI.');
  process.exit(0);
}

function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // English messages, so "not a git repository" is recognised on every system language.
    env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
    windowsHide: true,
  }).trim();
}

let commonDir;
try {
  if (git('rev-parse', '--show-prefix') !== '') {
    console.log(
      'This folder is not the top level of its git repository, so the hook is not installed here.',
    );
    process.exit(0);
  }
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

const targetDir = join(commonDir, 'orchtopus-hooks');
mkdirSync(targetDir, { recursive: true });

/** Writes `text` to `target` through a temp file and a rename; does nothing when already equal. */
function installFile(name, executable) {
  // Git runs the hook with sh, which fails on CRLF, so the copy is always LF.
  const text = readFileSync(join(import.meta.dirname, 'git-hooks', name), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  const target = join(targetDir, name);
  if (existsSync(target) && readFileSync(target, 'utf8') === text) return;
  const temp = `${target}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(temp, text);
    if (executable) chmodSync(temp, 0o755);
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    // A busy target (EPERM/EBUSY) is fine when a parallel run already wrote the same content.
    if (existsSync(target) && readFileSync(target, 'utf8') === text) return;
    console.error(
      `${name} could not be written to ${targetDir}: ${error.message}\nClose any running push, then run \`npm run hooks:install\` again.`,
    );
    process.exit(1);
  }
}

installFile('gitleaks.toml', false);
installFile('pre-push', true);

const hooksPath = targetDir.replace(/\\/g, '/');
let current = '';
try {
  current = git('config', '--local', '--get', 'core.hooksPath');
} catch {
  // Exit code 1 means the key is not set.
}
if (current !== hooksPath) {
  try {
    git('config', '--local', 'core.hooksPath', hooksPath);
  } catch (error) {
    console.error(
      `core.hooksPath could not be set: ${String(error.stderr ?? error.message).trim()}\nRun \`npm run hooks:install\` again.`,
    );
    process.exit(1);
  }
}

console.log(`Installed the pre-push gate in ${hooksPath}.`);
