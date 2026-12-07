// Vitest global setup: hides the machine's global and system git config from every
// test file, so a global excludes file, signing setting or askpass helper cannot
// change test results. One config file per run, deleted in the teardown.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'orchtopus-gitcfg-'));
  const file = join(dir, 'gitconfig');
  // Test remotes are local folders; the app's fetch allows only https and ssh unless the
  // user's global config allows more, as this file does for `file`.
  writeFileSync(
    file,
    '[user]\n\tname = Demo\n\temail = demo@example.test\n[protocol "file"]\n\tallow = always\n',
  );
  // Workers start after the global setup and inherit this environment; so does every
  // git child the tests spawn (runGit, the fixture helper `git`).
  process.env['GIT_CONFIG_GLOBAL'] = file;
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  return () => {
    rmSync(dir, { recursive: true, force: true });
  };
}
