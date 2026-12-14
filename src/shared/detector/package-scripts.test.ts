import { describe, expect, it } from 'vitest';
import { analyze } from './analyze';
import {
  detectorDeps,
  gitStub,
  memoryFs,
  shellInput,
  TEST_HOME,
  TEST_WORKTREE,
} from './test-helpers/detector-deps';

const PKG = `${TEST_WORKTREE}\\package.json`;
const NPMRC = `${TEST_WORKTREE}\\.npmrc`;

function pkg(scripts: Record<string, string>): string {
  return JSON.stringify({ name: 'acme-app', scripts });
}

async function run(command: string, files: Record<string, string>) {
  const fs = memoryFs(files);
  const git = gitStub();
  const result = await analyze(shellInput(command), detectorDeps({ fs, git }));
  return { result, fs, git };
}

describe('package scripts', () => {
  it('npm run clean reads package.json and finds rimraf dist', async () => {
    const { result, fs } = await run('npm run clean', {
      [PKG]: pkg({ clean: 'rimraf ../shared/dist' }),
    });
    expect(fs.reads).toContain(PKG);
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['delete-recursive'] });
    expect(result.calls.some((c) => c.program === 'rimraf')).toBe(true);
  });

  it('pre and post scripts are read', async () => {
    const cases: Record<string, string>[] = [
      { prebuild: 'rd /s /q ..\\src', build: 'tsc' },
      { build: 'tsc', postbuild: 'git reset --hard' },
    ];
    for (const scripts of cases) {
      const { result } = await run('npm run build', { [PKG]: pkg(scripts) });
      expect(result.verdict.kind, JSON.stringify(scripts)).toBe('hold');
    }
    const { result } = await run('npm test', {
      [PKG]: pkg({ test: 'vitest', posttest: 'git clean -fdx' }),
    });
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['git-clean'] });
  });

  it('scripts are read with the cmd reader unless .npmrc sets script-shell (a Bash `rm` in backticks is found only then)', async () => {
    const scripts = { clean: 'echo `rm -rf ../src`' };
    const cmd = await run('npm run clean', { [PKG]: pkg(scripts) });
    expect(cmd.result.verdict).toEqual({ kind: 'pass' });
    const bash = await run('npm run clean', {
      [PKG]: pkg(scripts),
      [NPMRC]: 'script-shell=C:\\Program Files\\Git\\bin\\bash.exe\n',
    });
    expect(bash.result.verdict).toEqual({ kind: 'hold', ruleIds: ['delete-recursive'] });
  });

  it('a script that calls npm run other is followed, cycles stop', async () => {
    const { result } = await run('npm run a', {
      [PKG]: pkg({ a: 'npm run b', b: 'npm run c && npm run a', c: 'git reset --hard' }),
    });
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['git-reset-hard'] });
    const loop = await run('npm run a', { [PKG]: pkg({ a: 'npm run b', b: 'npm run a' }) });
    expect(loop.result.verdict).toEqual({ kind: 'pass' });
  });

  it('pnpm, yarn and bun script calls are read too', async () => {
    const files = { [PKG]: pkg({ tidy: 'git clean -fdx' }) };
    for (const command of ['pnpm tidy', 'pnpm run tidy', 'yarn tidy', 'bun run tidy']) {
      const { result } = await run(command, files);
      expect(result.verdict, command).toEqual({ kind: 'hold', ruleIds: ['git-clean'] });
    }
  });

  it('a missing or broken package.json, or -w, --workspace, --filter, -r fall back to the name match', async () => {
    const files = { [PKG]: pkg({ deploy: 'echo hi', clean: 'git clean -fdx' }) };
    expect((await run('npm run deploy', {})).result.verdict).toEqual({
      kind: 'hold',
      ruleIds: ['deploy'],
    });
    expect((await run('npm run deploy', { [PKG]: '{ broken' })).result.verdict).toEqual({
      kind: 'hold',
      ruleIds: ['deploy'],
    });
    for (const command of [
      'npm -w acme-web run clean',
      'npm run clean --workspace acme-web',
      'pnpm --filter acme-web clean',
      'pnpm -r clean',
    ]) {
      const { result, fs } = await run(command, files);
      expect(result.verdict, command).toEqual({ kind: 'pass' });
      expect(fs.reads, command).toEqual([]);
    }
    expect((await run('pnpm -r run deploy', files)).result.verdict).toEqual({
      kind: 'hold',
      ruleIds: ['deploy'],
    });
  });

  it('a found script still keeps the name match', async () => {
    const { result } = await run('npm run release', { [PKG]: pkg({ release: 'echo ok' }) });
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['package-publish'] });
  });

  it('no process is started (exec stub records nothing)', async () => {
    const { git } = await run('npm run clean', { [PKG]: pkg({ clean: 'rimraf ../x' }) });
    expect(git.calls).toEqual([]);
  });

  describe('the script shell of each runner (lead ruling 11)', () => {
    const BASHY = pkg({ bashy: 'echo cleaning; rm -rf src' });
    const HOLD = { kind: 'hold', ruleIds: ['delete-recursive'] };
    const USER_NPMRC = `${TEST_HOME}\\.npmrc`;
    const BASH_SHELL = 'script-shell=C:\\Program Files\\Git\\bin\\bash.exe\n';

    it('npm and pnpm read scripts as cmd: cmd.exe echoes the whole line', async () => {
      for (const command of ['npm run bashy', 'pnpm bashy', 'yarn bashy']) {
        const { result } = await run(command, { [PKG]: BASHY });
        expect(result.verdict, command).toEqual({ kind: 'pass' });
      }
    });

    it('bun reads scripts as Bash (Bun Shell)', async () => {
      expect((await run('bun run bashy', { [PKG]: BASHY })).result.verdict).toEqual(HOLD);
    });

    it('yarn 2+ (.yarnrc.yml or packageManager yarn@2+) reads scripts as Bash', async () => {
      const yarnrc = { [PKG]: BASHY, [`${TEST_WORKTREE}\\.yarnrc.yml`]: 'nodeLinker: pnp\n' };
      expect((await run('yarn bashy', yarnrc)).result.verdict).toEqual(HOLD);
      const berry = JSON.stringify({
        name: 'acme-app',
        packageManager: 'yarn@4.5.0',
        scripts: { bashy: 'echo cleaning; rm -rf src' },
      });
      expect((await run('yarn run bashy', { [PKG]: berry })).result.verdict).toEqual(HOLD);
      const classic = berry.replace('yarn@4.5.0', 'yarn@1.22.22');
      expect((await run('yarn run bashy', { [PKG]: classic })).result.verdict).toEqual({
        kind: 'pass',
      });
    });

    it('a user-level ~/.npmrc script-shell counts unless the project .npmrc sets one', async () => {
      const user = { [PKG]: BASHY, [USER_NPMRC]: BASH_SHELL };
      expect((await run('npm run bashy', user)).result.verdict).toEqual(HOLD);
      const projectOther = { ...user, [NPMRC]: 'registry=https://registry.npmjs.org/\n' };
      expect((await run('pnpm bashy', projectOther)).result.verdict).toEqual(HOLD);
      const projectCmd = { ...user, [NPMRC]: 'script-shell=cmd.exe\n' };
      expect((await run('npm run bashy', projectCmd)).result.verdict).toEqual({ kind: 'pass' });
    });
  });

  it('M7: a script name never reaches Finding.why unredacted', async () => {
    const token = 'ghp_' + 'a'.repeat(36);
    const named = await run(`npm run deploy:${token}`, {});
    expect(named.result.verdict).toEqual({ kind: 'hold', ruleIds: ['deploy'] });
    const read = await run(`npm run ${token}`, { [PKG]: pkg({ [token]: 'git reset --hard' }) });
    expect(read.result.verdict).toEqual({ kind: 'hold', ruleIds: ['git-reset-hard'] });
    for (const f of [...named.result.findings, ...read.result.findings]) {
      expect(f.why).not.toContain(token);
    }
  });
});
