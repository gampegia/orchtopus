// Stored gh and glab aliases (M3 wave 1, spec C1 as amended): the alias files at the locations
// docs/evidence EV-I26 records, read without a `gh alias list` spawn. The fixtures under
// test-helpers/provider-aliases/ hold the config.yml gh 2.102.0 wrote and glab's aliases.yml.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from './analyze';
import {
  aliasFileLocations,
  parseGhAliases,
  readProviderAliases,
  type AliasEnv,
  type AliasFs,
  type AliasProgram,
} from './provider-aliases';
import { detectorDeps, shellInput } from './test-helpers/detector-deps';
import type { Verdict } from '../cases';

const FIXTURES = resolve(import.meta.dirname, 'test-helpers', 'provider-aliases');
const at = (...parts: string[]): string => join(FIXTURES, ...parts);
const nodeFs: AliasFs = { readFileSync, existsSync };
const onWindows = process.platform === 'win32';

const BLOCK: Verdict = {
  kind: 'hard-block',
  ruleId: 'pr-block',
  reason:
    'Orchtopus does not let sessions create or merge pull requests or merge requests. Commit and push your branch instead; Orchtopus opens the pull request after the user releases the work.',
};
const UNREADABLE: Verdict = { kind: 'hold', ruleIds: ['unreadable-command'] };

/** An environment that points nowhere except where a test says. */
function env(values: Record<string, string>): AliasEnv {
  return { USERPROFILE: at('none'), HOME: at('none'), LOCALAPPDATA: at('none'), ...values };
}

async function verdict(command: string, given: AliasEnv, fs: AliasFs = nodeFs): Promise<Verdict> {
  const deps = detectorDeps({
    providerAliases: (program: AliasProgram) =>
      Promise.resolve(readProviderAliases(program, given, fs)),
  });
  return (await analyze(shellInput(command), deps)).verdict;
}

describe('aliasFileLocations', () => {
  it('gh: the first set of GH_CONFIG_DIR, XDG_CONFIG_HOME, AppData, then the home folder', () => {
    const all = {
      GH_CONFIG_DIR: 'C:\\gh',
      XDG_CONFIG_HOME: 'C:\\xdg',
      APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\demo',
    };
    expect(aliasFileLocations('gh', all, 'win32')).toEqual(['C:\\gh\\config.yml']);
    const noGh = { ...all, GH_CONFIG_DIR: undefined };
    expect(aliasFileLocations('gh', noGh, 'win32')).toEqual(['C:\\xdg\\gh\\config.yml']);
    const noXdg = { ...noGh, XDG_CONFIG_HOME: undefined };
    // Windows environment names are not case-sensitive (`AppData`, `APPDATA`).
    expect(aliasFileLocations('gh', noXdg, 'win32')).toEqual([
      'C:\\Users\\demo\\AppData\\Roaming\\GitHub CLI\\config.yml',
    ]);
    expect(aliasFileLocations('gh', { USERPROFILE: 'C:\\Users\\demo' }, 'win32')).toEqual([
      'C:\\Users\\demo\\.config\\gh\\config.yml',
    ]);
    expect(aliasFileLocations('gh', { HOME: '/home/demo', APPDATA: '/x' }, 'linux')).toEqual([
      '/home/demo/.config/gh/config.yml',
    ]);
    // An empty value counts as unset, as in gh.
    expect(
      aliasFileLocations('gh', { GH_CONFIG_DIR: '', XDG_CONFIG_HOME: 'C:\\xdg' }, 'win32'),
    ).toEqual(['C:\\xdg\\gh\\config.yml']);
  });

  it('glab: GLAB_CONFIG_DIR alone, else legacy, XDG config home and XDG config folders', () => {
    expect(
      aliasFileLocations('glab', { GLAB_CONFIG_DIR: 'C:\\glab', USERPROFILE: 'C:\\u' }, 'win32'),
    ).toEqual(['C:\\glab\\aliases.yml']);
    expect(
      aliasFileLocations(
        'glab',
        {
          USERPROFILE: 'C:\\Users\\demo',
          LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
          ProgramData: 'C:\\ProgramData',
          APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
        },
        'win32',
      ),
    ).toEqual([
      'C:\\Users\\demo\\.config\\glab-cli\\aliases.yml',
      'C:\\Users\\demo\\AppData\\Local\\glab-cli\\aliases.yml',
      'C:\\ProgramData\\glab-cli\\aliases.yml',
      'C:\\Users\\demo\\AppData\\Roaming\\glab-cli\\aliases.yml',
    ]);
    expect(
      aliasFileLocations(
        'glab',
        { USERPROFILE: 'C:\\u', XDG_CONFIG_HOME: 'C:\\xdg', XDG_CONFIG_DIRS: 'C:\\a;C:\\b' },
        'win32',
      ),
    ).toEqual([
      'C:\\u\\.config\\glab-cli\\aliases.yml',
      'C:\\xdg\\glab-cli\\aliases.yml',
      'C:\\a\\glab-cli\\aliases.yml',
      'C:\\b\\glab-cli\\aliases.yml',
    ]);
    // On Linux the legacy folder is the XDG config home.
    expect(aliasFileLocations('glab', { HOME: '/home/demo' }, 'linux')).toEqual([
      '/home/demo/.config/glab-cli/aliases.yml',
      '/etc/xdg/glab-cli/aliases.yml',
    ]);
  });
});

describe.runIf(onWindows)('stored aliases block gh prc and glab prc', () => {
  it('gh alias under GH_CONFIG_DIR', async () => {
    const given = env({ GH_CONFIG_DIR: at('gh-config-dir') });
    expect(readProviderAliases('gh', given, nodeFs)).toEqual({
      co: 'pr checkout',
      prc: 'api -X POST repos/{owner}/{repo}/pulls',
    });
    expect(await verdict('gh prc', given)).toEqual(BLOCK);
    expect(await verdict('gh co 7', given)).toEqual({ kind: 'pass' });
  });

  it('gh alias under XDG_CONFIG_HOME', async () => {
    expect(await verdict('gh prc', env({ XDG_CONFIG_HOME: at('xdg') }))).toEqual(BLOCK);
  });

  it('gh alias under AppData', async () => {
    expect(await verdict('gh prc', env({ AppData: at('appdata') }))).toEqual(BLOCK);
  });

  it('glab alias under GLAB_CONFIG_DIR', async () => {
    expect(await verdict('glab prc', env({ GLAB_CONFIG_DIR: at('glab-config-dir') }))).toEqual(
      BLOCK,
    );
  });

  it('glab alias in the legacy ~/.config/glab-cli', async () => {
    expect(await verdict('glab prc', env({ USERPROFILE: at('glab-legacy', 'home') }))).toEqual(
      BLOCK,
    );
  });

  it('glab alias under the XDG config home (%LOCALAPPDATA%)', async () => {
    expect(
      await verdict('glab prc', env({ LOCALAPPDATA: at('glab-xdg', 'localappdata') })),
    ).toEqual(BLOCK);
  });

  it('glab alias under an XDG config folder (%ProgramData%)', async () => {
    expect(
      await verdict('glab prc', env({ ProgramData: at('glab-system', 'programdata') })),
    ).toEqual(BLOCK);
  });

  it('glab alias in the XDG config home when no config.yml exists anywhere', async () => {
    const given = env({ LOCALAPPDATA: at('glab-fallback', 'localappdata') });
    expect(readProviderAliases('glab', given, nodeFs)).toEqual({
      ci: 'pipeline ci',
      co: 'mr checkout',
      prc: 'api -X POST projects/:id/merge_requests',
    });
    expect(await verdict('glab prc', given)).toEqual(BLOCK);
  });

  it('a shell alias (!) is read as Bash', async () => {
    expect(await verdict('gh prc', env({ GH_CONFIG_DIR: at('gh-shell') }))).toEqual(BLOCK);
  });

  it('no alias file anywhere: an unknown sub-command runs the normal checks', async () => {
    const given = env({ GH_CONFIG_DIR: at('none'), GLAB_CONFIG_DIR: at('none') });
    expect(readProviderAliases('gh', given, nodeFs)).toEqual({});
    expect(await verdict('gh prc', given)).toEqual({ kind: 'pass' });
    expect(await verdict('glab prc', given)).toEqual({ kind: 'pass' });
  });

  it('an unreadable alias file: gh prc is held as unreadable-command', async () => {
    const broken = env({ GH_CONFIG_DIR: at('gh-broken') });
    expect(readProviderAliases('gh', broken, nodeFs)).toBe('unreadable');
    expect(await verdict('gh prc', broken)).toEqual(UNREADABLE);
    const denied: AliasFs = {
      existsSync: () => true,
      readFileSync: () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
    };
    const given = env({ GH_CONFIG_DIR: at('gh-config-dir') });
    expect(await verdict('gh prc', given, denied)).toEqual(UNREADABLE);
    // A gh command of its own never needs the aliases.
    expect(await verdict('gh pr list', given, denied)).toEqual({ kind: 'pass' });
    expect(await verdict('gh pr create', given, denied)).toEqual(BLOCK);
  });

  it('fix round 1 (spec N4): an unreadable glab alias file: glab prc is held', async () => {
    const broken = env({ GLAB_CONFIG_DIR: at('glab-broken') });
    expect(readProviderAliases('glab', broken, nodeFs)).toBe('unreadable');
    expect(await verdict('glab prc', broken)).toEqual(UNREADABLE);
    expect(await verdict('glab mr list', broken)).toEqual({ kind: 'pass' });
  });
});

describe('stored aliases: limits (fix round 1)', () => {
  const stored = async (command: string, aliases: Record<string, string>): Promise<Verdict> => {
    const deps = detectorDeps({ providerAliases: () => Promise.resolve(aliases) });
    return (await analyze(shellInput(command), deps)).verdict;
  };

  it('spec N4: an alias chain deeper than three holds; three steps are still read', async () => {
    expect(await stored('gh a1', { a1: 'a2', a2: 'a3', a3: 'a4', a4: 'pr list' })).toEqual(
      UNREADABLE,
    );
    expect(await stored('gh a1', { a1: 'a2', a2: 'a3', a3: 'pr create' })).toEqual(BLOCK);
    expect(await stored('gh a1', { a1: 'a2', a2: 'a3', a3: 'pr list' })).toEqual({
      kind: 'pass',
    });
  });

  it('security N5: an alias file over 1 MiB is unreadable, so gh prc holds', () => {
    const huge: AliasFs = {
      existsSync: () => true,
      statSync: () => ({ size: 2 * 1024 * 1024 }),
      readFileSync: () => {
        throw new Error('a file over the cap is not read');
      },
    };
    const given = env({ GH_CONFIG_DIR: at('gh-config-dir') });
    expect(readProviderAliases('gh', given, huge)).toBe('unreadable');
    const text: AliasFs = {
      existsSync: () => true,
      readFileSync: () => `aliases:\n    prc: ${'x'.repeat(1024 * 1024)}\n`,
    };
    expect(readProviderAliases('gh', given, text)).toBe('unreadable');
  });

  it('security N1: a command that changes where the aliases live holds an alias-shaped call', async () => {
    for (const command of [
      'GH_CONFIG_DIR=./cfg gh prc2',
      'export XDG_CONFIG_HOME=/tmp/x; gh prc2',
      'GLAB_CONFIG_DIR=./cfg glab mrc2',
      'gh alias import a.yml && gh prc2',
      "gh alias set prc2 - <<< 'pr create' && gh prc2",
    ]) {
      expect(await stored(command, {}), command).toEqual(UNREADABLE);
    }
    // A built-in sub-command never needs the stored aliases.
    expect(await stored('GH_CONFIG_DIR=./cfg gh pr list', {})).toEqual({ kind: 'pass' });
  });
});

describe('parseGhAliases', () => {
  it.each([
    ['version: 1\n', {}],
    ['aliases: {}\n', {}],
    ['aliases:\n', {}],
    [
      'aliases:\n  prs: \'!gh pr create\'\n  x: "a \\"b\\""\n',
      { prs: '!gh pr create', x: 'a "b"' },
    ],
    ['aliases:\n    co: pr checkout # a comment\nbrowser:\n', { co: 'pr checkout' }],
    ["aliases:\n    it's: 'it''s'\n", { "it's": "it's" }],
  ])('reads %j', (text, aliases) => {
    expect(parseGhAliases(text)).toEqual(aliases);
  });

  it.each([
    'aliases:\n  prc: |\n    pr create\n',
    'aliases:\n  prc: >\n    pr create\n',
    'aliases:\n  prc:\n    nested: x\n',
    'aliases:\n  - pr create\n',
    'aliases: {prc: pr create}\n',
    "aliases:\n  prc: 'pr create\n",
    'aliases:\n  prc: !tag x\n',
    'aliases:\n  prc: &a pr create\n',
    'aliases:\n  a: x\n   b: y\n',
    'aliases:\n  a: x\naliases:\n  b: y\n',
  ])('cannot read %j', (text) => {
    expect(parseGhAliases(text)).toBe('unreadable');
  });
});
