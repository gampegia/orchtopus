// Creates the throwaway test repo %TEMP%\orchtopus-spike-w2b\acme-web.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { P } from './lib.mjs';

const git = (...a) => execFileSync('git', a, { cwd: P.repo, stdio: 'pipe', encoding: 'utf8' });
if (!existsSync(join(P.repo, '.git'))) {
  mkdirSync(P.repo, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Acme Dev');
  git('config', 'user.email', 'dev@acme.invalid');
  writeFileSync(
    join(P.repo, 'README.md'),
    '# acme-web\n\nThrowaway project for the side chat spike.\n',
  );
  git('add', '.');
  git('commit', '-q', '-m', 'Initial commit');
}
console.log(`repo ready: ${P.repo.replace(/^.*[\\/](orchtopus-spike-w2b)/, '%TEMP%\\$1')}`);
