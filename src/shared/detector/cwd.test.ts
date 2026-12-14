import { describe, expect, it } from 'vitest';
import { readCommand } from './read';
import { readerDeps } from './test-helpers/fixtures';
import type { Cwd, NormalCall } from './types';

const CWD = 'C:\\work\\acme-app';
const deps = readerDeps();

async function cwdOf(
  text: string,
  program: string,
  shell: 'bash' | 'pwsh' = 'bash',
  index = 0,
): Promise<Cwd> {
  const result = await readCommand({ text, shell, cwd: CWD, deps });
  const calls = result.calls.filter((c: NormalCall) => c.program === program);
  const call = calls[index];
  if (call === undefined) throw new Error(`no call ${program} in ${text}`);
  return call.cwd;
}

const known = (path: string): Cwd => ({ kind: 'known', path });

describe('trackCwd', () => {
  it('cd sub && rm -rf x runs in <cwd>\\sub', async () => {
    expect(await cwdOf('cd sub && rm -rf x', 'rm')).toEqual(known(`${CWD}\\sub`));
  });

  it('cd .. && x leaves the worktree', async () => {
    expect(await cwdOf('cd .. && x', 'x')).toEqual(known('C:\\work'));
  });

  it.each([
    ['cd "$D" && x', 'x'],
    ['false || cd x; y', 'y'],
    ['if t; then cd x; fi; y', 'y'],
    ['cd x | cat; y', 'y'],
    ['cd -; y', 'y'],
    ['popd; y', 'y'],
    ['for d in a b; do cd $d; done; y', 'y'],
    ['f() { cd x; }; y', 'y'],
  ])('%s gives unknown', async (text, program) => {
    expect((await cwdOf(text, program)).kind).toBe('unknown');
  });

  it('a cd right of && makes the cwd unknown after the end of its and-or list', async () => {
    expect((await cwdOf('a && cd x; y', 'y')).kind).toBe('unknown');
    expect((await cwdOf('a && cd x\ny', 'y')).kind).toBe('unknown');
    expect(await cwdOf('a && cd x && y', 'y')).toEqual(known(`${CWD}\\x`));
    expect(await cwdOf('cd x && y; z', 'z')).toEqual(known(`${CWD}\\x`));
    expect((await cwdOf('a && Set-Location x; y', 'y', 'pwsh')).kind).toBe('unknown');
    expect(await cwdOf('a && Set-Location x && y', 'y', 'pwsh')).toEqual(known(`${CWD}\\x`));
    const cmd = 'cmd /c "a && cd x && y & z"';
    expect(await cwdOf(cmd, 'y')).toEqual(known(`${CWD}\\x`));
    expect((await cwdOf(cmd, 'z')).kind).toBe('unknown');
  });

  it('command cd x and builtin cd x move like cd x', async () => {
    expect(await cwdOf('command cd sub && rm -rf x', 'rm')).toEqual(known(`${CWD}\\sub`));
    expect(await cwdOf('builtin cd sub; rm -rf x', 'rm')).toEqual(known(`${CWD}\\sub`));
  });

  it('M3: command cd and builtin cd in a loop or function make the cwd unknown', async () => {
    expect((await cwdOf('for d in a b; do command cd x; done; y', 'y')).kind).toBe('unknown');
    expect((await cwdOf('for d in a b; do rm -rf x; builtin cd sub; done', 'rm')).kind).toBe(
      'unknown',
    );
    expect((await cwdOf('f() { builtin cd x; }; y', 'y')).kind).toBe('unknown');
  });

  it('a loop or case without a cd keeps the cwd; a cd inside case makes it unknown', async () => {
    expect(await cwdOf('for d in a b; do echo $d; done; y', 'y')).toEqual(known(CWD));
    expect(await cwdOf('while false; do rm -rf x; done', 'rm')).toEqual(known(CWD));
    expect((await cwdOf('case $v in a) cd x;; esac; y', 'y')).kind).toBe('unknown');
  });

  it('I3: eval, iex and source run in this shell, so a cd inside makes the cwd unknown', async () => {
    expect((await cwdOf('eval "cd .."; rm -rf build', 'rm')).kind).toBe('unknown');
    expect((await cwdOf('source ./env.sh; rm -rf build', 'rm')).kind).toBe('unknown');
    expect(
      (await cwdOf("iex 'cd ..'; Remove-Item -Recurse build", 'remove-item', 'pwsh')).kind,
    ).toBe('unknown');
    expect(await cwdOf('eval "echo hi"; rm -rf build', 'rm')).toEqual(known(CWD));
    // eval keeps the pushd stack.
    expect(await cwdOf('pushd a; eval "popd; rm -rf x"', 'rm')).toEqual(known(CWD));
  });

  it('I4: wrapper chdir options set the inner cwd', async () => {
    expect(await cwdOf('pnpm -C ../other exec rm -rf build', 'rm')).toEqual(
      known('C:\\work\\other'),
    );
    expect(await cwdOf('sudo --chdir=/c/other rm -rf build', 'rm')).toEqual(known('C:\\other'));
    expect(await cwdOf('yarn --cwd x exec rm -rf build', 'rm')).toEqual(known(`${CWD}\\x`));
    expect(await cwdOf('uv --directory x run rm -rf build', 'rm')).toEqual(known(`${CWD}\\x`));
    expect((await cwdOf('wsl --cd x rm -rf y', 'rm')).kind).toBe('unknown');
    expect(await cwdOf('env -C /c/other -S "rm -rf build"', 'rm')).toEqual(known('C:\\other'));
    expect((await cwdOf('find . -execdir rm {} \\;', 'rm')).kind).toBe('unknown');
  });

  it('I4: GIT_DIR or GIT_WORK_TREE make the cwd of git unknown', async () => {
    expect((await cwdOf('GIT_WORK_TREE=/c/other git reset --hard', 'git')).kind).toBe('unknown');
    expect((await cwdOf('env GIT_DIR=x git status', 'git')).kind).toBe('unknown');
    expect((await cwdOf("$env:GIT_DIR='x'; git reset --hard", 'git', 'pwsh')).kind).toBe('unknown');
    expect(await cwdOf('git status', 'git')).toEqual(known(CWD));
  });

  it('C3 and I2: cmd cd.. and cd\\ move, cd to another drive without /d does not', async () => {
    expect(await cwdOf('cmd /c "cd.. && rd /s /q build"', 'rd')).toEqual(known('C:\\work'));
    expect(await cwdOf('cmd /c "cd\\\\ && rd /s /q build"', 'rd')).toEqual(known('C:\\'));
    expect(await cwdOf('cmd /c "cd D:\\other && rd /s /q build"', 'rd')).toEqual(known(CWD));
    expect(await cwdOf('cmd /c "cd /d D:\\other && rd /s /q build"', 'rd')).toEqual(
      known('D:\\other'),
    );
  });

  it('I2 and I3: PowerShell cd.. and cd\\ move, a dot-sourced script makes the cwd unknown', async () => {
    expect(await cwdOf('cd..; y', 'y', 'pwsh')).toEqual(known('C:\\work'));
    expect(await cwdOf('cd\\; y', 'y', 'pwsh')).toEqual(known('C:\\'));
    expect((await cwdOf('. ./setup.ps1; y', 'y', 'pwsh')).kind).toBe('unknown');
  });

  it('(cd x); y keeps the old cwd', async () => {
    expect(await cwdOf('(cd x); y', 'y')).toEqual(known(CWD));
    expect(await cwdOf('echo $(cd x); y', 'y')).toEqual(known(CWD));
    expect(await cwdOf('bash -c "cd x"; y', 'y')).toEqual(known(CWD));
  });

  it('pushd x; popd; y returns', async () => {
    expect(await cwdOf('pushd x; z; popd; y', 'z')).toEqual(known(`${CWD}\\x`));
    expect(await cwdOf('pushd x; z; popd; y', 'y')).toEqual(known(CWD));
  });

  it('Set-Location src; y and sl src; y work', async () => {
    expect(await cwdOf('Set-Location src; y', 'y', 'pwsh')).toEqual(known(`${CWD}\\src`));
    expect(await cwdOf('sl src; y', 'y', 'pwsh')).toEqual(known(`${CWD}\\src`));
    expect(await cwdOf('Set-Location -Path ..\\acme-web; y', 'y', 'pwsh')).toEqual(
      known('C:\\work\\acme-web'),
    );
    expect(await cwdOf('Push-Location src; Pop-Location; y', 'y', 'pwsh')).toEqual(known(CWD));
    expect((await cwdOf('if ($a) { cd src }; y', 'y', 'pwsh')).kind).toBe('unknown');
    expect((await cwdOf('Set-Location $D; y', 'y', 'pwsh')).kind).toBe('unknown');
  });

  it('cmd /c "cd /d C:\\r && rd /s x" knows its cwd inside only', async () => {
    const text = 'cmd /c "cd /d C:\\r && rd /s x"; y';
    expect(await cwdOf(text, 'rd')).toEqual(known('C:\\r'));
    expect(await cwdOf(text, 'y')).toEqual(known(CWD));
  });

  it('git -C "../acme web" reset --hard has the quoted value as the call\'s cwd', async () => {
    expect(await cwdOf('git -C "../acme web" reset --hard', 'git')).toEqual(
      known('C:\\work\\acme web'),
    );
    expect(await cwdOf('git --work-tree=/c/demo/acme-web status', 'git')).toEqual(
      known('C:\\demo\\acme-web'),
    );
    expect((await cwdOf('git -C "$R" status', 'git')).kind).toBe('unknown');
    // -C sets the cwd of its own call only.
    expect(await cwdOf('git -C sub status; y', 'y')).toEqual(known(CWD));
  });

  it('-C a -C b chains', async () => {
    expect(await cwdOf('git -C a -C b status', 'git')).toEqual(known(`${CWD}\\a\\b`));
  });
});
