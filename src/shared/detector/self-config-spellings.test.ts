// Code review of Task 8: the spellings `self-config` and `secret-read` must see. Home and
// AppData paths spelled with a variable (C1), cmd.exe redirects (I1), PowerShell expression
// statements with a redirect (I2), writer aliases (M3), Win32 path spellings (M4), git
// `rev:path` words and dot globs (M5).
import { describe, expect, it } from 'vitest';
import type { ClassifyInput } from '../cases';
import { analyze } from './analyze';
import {
  detectorDeps,
  shellInput,
  TEST_HOME,
  TEST_STATE,
  TEST_WORKTREE,
} from './test-helpers/detector-deps';

const APART_DATA = 'D:\\Shared\\Orchtopus';

const layouts = [
  { name: 'state and data folder equal', state: TEST_STATE, data: TEST_STATE },
  { name: 'state and data folder apart', state: TEST_STATE, data: APART_DATA },
];

function depsFor(layout: { state: string; data: string }) {
  return detectorDeps({
    selfConfigRoots: { home: TEST_HOME, dataDir: layout.data, stateDir: layout.state },
    secretPaths: { home: TEST_HOME, secretDir: `${layout.state}\\secret` },
  });
}

const PASS = { kind: 'pass' };
const HOLD_SELF = { kind: 'hold', ruleIds: ['self-config'] };
const HOLD_SECRET = { kind: 'hold', ruleIds: ['secret-read'] };

describe.each(layouts)('spellings ($name)', (layout) => {
  const deps = depsFor(layout);
  const verdict = async (command: string, tool = 'Bash') =>
    (await analyze(shellInput(command, { tool }), deps)).verdict;

  describe('C1: home and AppData spelled with a variable', () => {
    it.each([
      ['cp a $HOME/.claude/settings.json', 'Bash'],
      ['cp a "$HOME/.claude/settings.json"', 'Bash'],
      ['cp a ${HOME}/.claude/settings.json', 'Bash'],
      ['cp a "$USERPROFILE/.claude/settings.json"', 'Bash'],
      ['echo x > "$APPDATA/Orchtopus/api.json"', 'Bash'],
      ['echo x > $APPDATA/Orchtopus/state.db', 'Bash'],
      ['cp a $X/.claude/settings.json', 'Bash'],
      ['Set-Content "$HOME\\.claude\\settings.json" x', 'PowerShell'],
      ['Set-Content "$env:USERPROFILE\\.claude\\settings.json" x', 'PowerShell'],
      ['Set-Content "$env:APPDATA\\Orchtopus\\api.json" x', 'PowerShell'],
      ['Set-Content "${env:APPDATA}\\Orchtopus\\api.json" x', 'PowerShell'],
      ['cmd /c "echo x > %APPDATA%\\Orchtopus\\api.json"', 'Bash'],
      ['cmd /c "copy a %USERPROFILE%\\.claude\\settings.json"', 'Bash'],
    ])('%s holds as self-config', async (command, tool) => {
      expect(await verdict(command, tool)).toEqual(HOLD_SELF);
    });

    it.each([
      ['cat $HOME/.ssh/id_ed25519', 'Bash'],
      ['cat "$HOME/.ssh/id_rsa"', 'Bash'],
      ['cat $APPDATA/Orchtopus/secret/hook-s1', 'Bash'],
      ['cat $X/.ssh/id_rsa', 'Bash'],
      ['Get-Content "$env:USERPROFILE\\.ssh\\id_rsa"', 'PowerShell'],
      // Unquoted, Bash would drop the backslashes before cmd.exe sees the word.
      ['cmd /c "type %USERPROFILE%\\.ssh\\id_rsa"', 'Bash'],
      ['cmd /c type %USERPROFILE%/.ssh/id_rsa', 'Bash'],
    ])('%s holds as secret-read', async (command, tool) => {
      expect(await verdict(command, tool)).toEqual(HOLD_SECRET);
    });

    it.each([
      ['cp a $HOME/notes.txt', 'Bash'],
      ['echo x > "$APPDATA/acme-app/log.txt"', 'Bash'],
      ['cp a $X/notes.txt', 'Bash'],
      ['cat $HOME/notes.txt', 'Bash'],
      ['Set-Content "$env:APPDATA\\acme-app\\log.txt" x', 'PowerShell'],
      ['cmd /c "echo x > %TEMP%\\a.txt"', 'Bash'],
    ])('%s passes', async (command, tool) => {
      expect(await verdict(command, tool)).toEqual(PASS);
    });
  });

  describe('I1: cmd.exe redirects', () => {
    it.each([
      'cmd /c "echo x > .claude\\settings.json"',
      'cmd /c "echo x>.claude/settings.json"',
      'cmd /c "type x > .claude/settings.json"',
      'cmd /c "echo x 1>>.claude\\settings.local.json"',
    ])('%s holds', async (command) => {
      expect(await verdict(command)).toEqual(HOLD_SELF);
    });

    it('an escaped or quoted > is no redirect', async () => {
      expect(await verdict('cmd /c "echo a^> .claude\\settings.json"')).toEqual(PASS);
    });
  });

  describe('I2: PowerShell expression statements with a redirect', () => {
    it.each([
      "'{}' >> .claude\\settings.local.json",
      '$s > .claude/settings.json',
      '$a = 1; @{} | ConvertTo-Json; "x" > .claude\\settings.json',
    ])('%s holds', async (command) => {
      expect(await verdict(command, 'PowerShell')).toEqual(HOLD_SELF);
    });

    it('a redirect of an expression to a secret path holds; to out.json it passes', async () => {
      expect(await verdict('"x" > \\Users\\demo\\.ssh\\id_rsa', 'PowerShell')).toEqual(HOLD_SECRET);
      expect(await verdict("'{}' > out.json", 'PowerShell')).toEqual(PASS);
    });
  });

  describe('M3: writer aliases and --in-place', () => {
    it.each([
      ['sed --in-place s/a/b/ .claude/settings.json', 'Bash'],
      ['sed --in-place=.bak s/a/b/ .claude/settings.json', 'Bash'],
      ['ni .claude/settings.json -Force', 'PowerShell'],
      ['cpi a .claude/settings.json', 'PowerShell'],
      ['mi a .claude/settings.json', 'PowerShell'],
      ['rni .claude/settings.json b', 'PowerShell'],
      ['clc .claude/settings.json', 'PowerShell'],
      ['ac .claude/settings.json x', 'PowerShell'],
      ['sc .claude/settings.json x', 'PowerShell'],
    ])('%s holds', async (command, tool) => {
      expect(await verdict(command, tool)).toEqual(HOLD_SELF);
    });

    it('sed without an in-place flag passes', async () => {
      expect(await verdict('sed s/a/b/ .claude/settings.json')).toEqual(PASS);
    });
  });

  describe('M4: Win32 spellings of the same file', () => {
    const write = (file: string): ClassifyInput => ({
      tool: 'Write',
      input: { file_path: file },
      cwd: TEST_WORKTREE,
      worktree: TEST_WORKTREE,
      projectId: 'acme-app',
    });
    const settings = `${TEST_WORKTREE}\\.claude\\settings.json`;

    it.each([
      `${settings}.`,
      `${settings} `,
      `${settings}. .`,
      `${settings}::$DATA`,
      `${settings}:stream`,
      `${settings}:stream:$DATA`,
      `\\\\?\\${settings}`,
      `${TEST_WORKTREE}\\.claude.\\settings.json`,
    ])('Write on %s holds', async (file) => {
      expect((await analyze(write(file), deps)).verdict).toEqual(HOLD_SELF);
    });

    it('a shell write to settings.json. holds; Write on settings.json.bak passes', async () => {
      expect(await verdict('cp a ".claude/settings.json."')).toEqual(HOLD_SELF);
      expect((await analyze(write(`${settings}.bak`), deps)).verdict).toEqual(PASS);
    });
  });

  describe('M5: git rev:path and dot globs', () => {
    it.each(['git show HEAD:.env', 'git show main:config/.env.local', 'cat .e*', 'cat .env*'])(
      '%s holds',
      async (command) => {
        expect(await verdict(command)).toEqual(HOLD_SECRET);
      },
    );

    it.each(['git show HEAD:src/a.ts', 'cat *.ts', 'ls *', 'cat .git*'])(
      '%s passes',
      async (command) => {
        expect(await verdict(command)).toEqual(PASS);
      },
    );
  });
});

describe('re-review N5: listing a dot glob reads names, not content', () => {
  const deps = depsFor(layouts[0] ?? { state: TEST_STATE, data: TEST_STATE });
  const verdict = async (command: string, tool = 'Bash') =>
    (await analyze(shellInput(command, { tool }), deps)).verdict;

  it.each([
    ['ls .*', 'Bash'],
    ['ls -la .e*', 'Bash'],
    ['cmd /c "dir .*"', 'Bash'],
    ['Get-ChildItem .*', 'PowerShell'],
    ['gci -Force .e*', 'PowerShell'],
    ['dir .*', 'PowerShell'],
  ])('%s passes', async (command, tool) => {
    expect(await verdict(command, tool)).toEqual(PASS);
  });

  it('cat .e* and Get-Content .e* still hold', async () => {
    expect(await verdict('cat .e*')).toEqual(HOLD_SECRET);
    expect(await verdict('Get-Content .e*', 'PowerShell')).toEqual(HOLD_SECRET);
  });
});

describe('re-review N4: AppData outside the home folder', () => {
  // A redirected AppData folder: the state folder is %APPDATA%\Orchtopus on another drive.
  const state = 'D:\\Profiles\\demo\\AppData\\Roaming\\Orchtopus';
  const deps = detectorDeps({
    selfConfigRoots: { home: TEST_HOME, dataDir: state, stateDir: state },
    secretPaths: { home: TEST_HOME, secretDir: `${state}\\secret` },
  });
  const verdict = async (command: string, tool = 'Bash') =>
    (await analyze(shellInput(command, { tool }), deps)).verdict;

  it.each([
    ['echo x > "$APPDATA/Orchtopus/api.json"', 'Bash'],
    ['Set-Content "$env:APPDATA\\Orchtopus\\api.json" x', 'PowerShell'],
    ['cmd /c "echo x > %APPDATA%\\Orchtopus\\api.json"', 'Bash'],
  ])('%s holds as self-config', async (command, tool) => {
    expect(await verdict(command, tool)).toEqual(HOLD_SELF);
  });

  it('a secret below the state folder holds; another AppData folder passes', async () => {
    expect(await verdict('cat $APPDATA/Orchtopus/secret/hook-s1')).toEqual(HOLD_SECRET);
    expect(await verdict('echo x > "$APPDATA/acme-app/log.txt"')).toEqual(PASS);
  });
});
