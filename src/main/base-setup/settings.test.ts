import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveDataPaths, sessionFiles, type DataPaths } from '../data-folder';
import { makeTempDir, type TempDir } from '../store/testing';
import { HOOK_TIMEOUT_S } from '../timings';
import type { RuleDef } from '../../shared/detector/types';
import {
  buildSessionSettings,
  checkDataFolderPath,
  DEFAULT_SSH_DENY,
  HOOK_OFF_ENV,
  hookInvocation,
  STATE_HOOK_EVENTS,
  writeSessionFiles,
  type ClaudeSettings,
  type CommandHook,
  type HookGroup,
  type SessionSettingsInput,
} from './settings';

/** Built at runtime so no token-shaped literal sits in the source. */
const SECRET = ['ghp', '0123456789abcdef', 'SECRET'].join('_');

let temp: TempDir;
let paths: DataPaths;

beforeEach(() => {
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
});

afterEach(() => {
  temp.remove();
});

const RULE: RuleDef = {
  id: 'acme-app-drop-db',
  kind: 'hold',
  default: true,
  title: 'Drops the demo database',
  plain: 'Deletes the acme-app demo database.',
  match: [{ program: 'acme-db', args: ['drop'] }],
};

function input(overrides: Partial<SessionSettingsInput> = {}): SessionSettingsInput {
  return {
    launcher: hookInvocation(paths, 'C:\\Windows'),
    remotes: [
      { name: 'origin', url: 'https://github.com/acme/acme-app.git' },
      { name: 'upstream', url: 'git@gitlab.com:acme/acme-app.git' },
    ],
    projectName: 'acme-app',
    denyHomeSsh: DEFAULT_SSH_DENY,
    sessionId: 'sess-1',
    claudeVersion: '2.1.332',
    home: 'C:\\Users\\demo',
    claudeConfigDir: 'C:\\Users\\demo\\.claude',
    projectAllowRules: ['Bash(npm run lint)'],
    disabledPluginIds: [],
    worktree: 'C:\\work\\acme-app\\.claude\\worktrees\\upload-fix',
    projectId: 'acme-app',
    protectedBranches: ['main'],
    gitExe: 'C:\\Program Files\\Git\\cmd\\git.exe',
    dataDir: paths.root,
    ruleSettings: { disabled: [], enabled: [], exemptRegenerable: true },
    projectRules: [RULE],
    allowedMods: [{ id: 'acme-lint@acme-market', patterns: ['tool.call'] }],
    ...overrides,
  };
}

const build = (overrides: Partial<SessionSettingsInput> = {}): ClaudeSettings =>
  buildSessionSettings(paths, input(overrides));

const CMD = 'C:\\Windows\\System32\\cmd.exe';

function hookFor(mode: string, extra: Partial<CommandHook> = {}): CommandHook {
  return { type: 'command', command: CMD, args: ['/d', '/c', paths.launcher, mode], ...extra };
}

function groups(settings: ClaudeSettings, event: string): HookGroup[] {
  return settings.hooks[event] ?? [];
}

function group(settings: ClaudeSettings, event: string, matcher: string): HookGroup | undefined {
  return groups(settings, event).find((g) => g.matcher === matcher);
}

function allHooks(settings: ClaudeSettings): CommandHook[] {
  return Object.values(settings.hooks).flatMap((list) => list.flatMap((g) => g.hooks));
}

describe('buildSessionSettings: hook table (spec 2.1)', () => {
  it('PermissionRequest hook: no matcher, mode ask, timeout 600 (equal to HOOK_TIMEOUT_S), no onFailure', () => {
    expect(HOOK_TIMEOUT_S).toBe(600);
    expect(groups(build(), 'PermissionRequest')).toEqual([
      { hooks: [hookFor('ask', { timeout: HOOK_TIMEOUT_S })] },
    ]);
  });

  it('PreToolUse on Bash|PowerShell: mode check, timeout 600, onFailure block', () => {
    expect(group(build(), 'PreToolUse', 'Bash|PowerShell')).toEqual({
      matcher: 'Bash|PowerShell',
      hooks: [hookFor('check', { timeout: 600, onFailure: 'block' })],
    });
  });

  it('PreToolUse on Edit|Write|MultiEdit|NotebookEdit: mode check, timeout 600, onFailure block', () => {
    expect(group(build(), 'PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit')).toEqual({
      matcher: 'Edit|Write|MultiEdit|NotebookEdit',
      hooks: [hookFor('check', { timeout: 600, onFailure: 'block' })],
    });
  });

  it('PreToolUse on mcp__.*: mode pr-block, timeout 10, onFailure block', () => {
    expect(group(build(), 'PreToolUse', 'mcp__.*')).toEqual({
      matcher: 'mcp__.*',
      hooks: [hookFor('pr-block', { timeout: 10, onFailure: 'block' })],
    });
  });

  it('PreSkillShellCommand on Bash|PowerShell: mode skill-check, timeout 10, onFailure block, not async', () => {
    const list = groups(build(), 'PreSkillShellCommand');
    expect(list).toEqual([
      {
        matcher: 'Bash|PowerShell',
        hooks: [hookFor('skill-check', { timeout: 10, onFailure: 'block' })],
      },
    ]);
    expect(list[0]?.hooks[0]?.async).toBeUndefined();
  });

  it('PermissionDenied: state, async', () => {
    expect(groups(build(), 'PermissionDenied')).toEqual([
      { hooks: [hookFor('state', { async: true })] },
    ]);
  });

  it('nine state events are async with no timeout and no onFailure', () => {
    expect(STATE_HOOK_EVENTS).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'Stop',
      'SessionEnd',
      'Notification',
      'MessageDisplay',
    ]);
    const settings = build();
    for (const event of STATE_HOOK_EVENTS) {
      expect(groups(settings, event)[0], event).toEqual({
        hooks: [hookFor('state', { async: true })],
      });
    }
  });

  it('writes exactly the events of spec 2.1 and the PreToolUse groups in table order', () => {
    const settings = build();
    expect(Object.keys(settings.hooks).sort()).toEqual(
      [
        ...STATE_HOOK_EVENTS,
        'PermissionRequest',
        'PreSkillShellCommand',
        'PermissionDenied',
      ].sort(),
    );
    expect(groups(settings, 'PreToolUse').map((g) => [g.matcher, g.hooks[0]?.args[3]])).toEqual([
      [undefined, 'state'],
      ['Bash|PowerShell', 'check'],
      ['Edit|Write|MultiEdit|NotebookEdit', 'check'],
      ['mcp__.*', 'pr-block'],
    ]);
  });

  it('every hook runs System32\\cmd.exe with args /d /c <launcher> <mode>', () => {
    const hooks = allHooks(build());
    // 9 state events, PermissionRequest, 3 more PreToolUse groups, PreSkillShellCommand, PermissionDenied.
    expect(hooks).toHaveLength(15);
    for (const hook of hooks) {
      expect(hook.command).toBe(join('C:\\Windows', 'System32', 'cmd.exe'));
      expect(hook.args.slice(0, 3)).toEqual([
        '/d',
        '/c',
        join(temp.dir, 'bin', 'orchtopus-hook.cmd'),
      ]);
      expect(hook.args).toHaveLength(4);
    }
  });
});

describe('buildSessionSettings: keys (spec 2.5)', () => {
  it("env equals the five HOOK_OFF_ENV names set to '' plus the plugin-dir watch switch, the marker and the blanked guard names", () => {
    expect(build().env).toEqual({
      ...Object.fromEntries(HOOK_OFF_ENV.map((name) => [name, ''])),
      CLAUDE_CODE_PLUGIN_DIR_WATCH: '0',
      ORCHTOPUS_SESSION: 'sess-1',
      ORCHTOPUS_STATE: paths.stateRoot,
      ORCHTOPUS_GUARD_URL: '',
      ORCHTOPUS_GUARD_TOKEN: '',
      ORCHTOPUS_GUARD_LAYERS: '',
    });
    expect(HOOK_OFF_ENV).toHaveLength(5);
  });

  it('permissions.disableBypassPermissionsMode is "disable"', () => {
    expect(build().permissions.disableBypassPermissionsMode).toBe('disable');
  });

  it('disableAllHooks is false', () => {
    expect(build().disableAllHooks).toBe(false);
  });

  it('crossSessionInbound is absent', () => {
    expect('crossSessionInbound' in build()).toBe(false);
  });

  it('project allow rules land in permissions.allow', () => {
    expect(
      build({ projectAllowRules: ['Bash(npm test)', 'Read(./docs/**)'] }).permissions.allow,
    ).toEqual(['Bash(npm test)', 'Read(./docs/**)']);
  });

  it('deny rules are the M1 four plus the table of spec 2.5', () => {
    const deny = build().permissions.deny;
    expect(deny.slice(0, 4)).toEqual([
      'Read(./.env)',
      'Read(./.env.*)',
      'Read(./secrets/**)',
      'Read(~/.ssh/**)',
    ]);
    expect(deny).toContain('Edit(~/.claude/settings*.json)');
    expect(deny).toContain('Edit(~/.claude/dev-mods/**)');
  });

  it('enabledPlugins false for each disabled id', () => {
    expect(
      build({ disabledPluginIds: ['acme-notes@synced', 'acme-review@acme-market'] }).enabledPlugins,
    ).toEqual({
      'acme-notes@synced': false,
      'acme-review@acme-market': false,
    });
    expect(build().enabledPlugins).toBeUndefined();
  });

  it('refuses a Claude Code older than the floor', () => {
    expect(() => build({ claudeVersion: '2.1.331' })).toThrow(/older than 2\.1\.332/);
    // Not read yet at app start: written, the start gate refuses null before any start.
    expect(() => build({ claudeVersion: null })).not.toThrow();
  });

  it('autoMode environment starts with $defaults and names stripped remotes', () => {
    expect(build().autoMode.environment).toEqual([
      '$defaults',
      "Source control: the git remotes of acme-app are https://github.com/acme/acme-app.git, git@gitlab.com:acme/acme-app.git; pushing this session's own feature branch there is routine.",
    ]);
    expect(build({ remotes: [] }).autoMode.environment[1]).toBe(
      'Source control: acme-app has no git remote.',
    );
  });

  it('keeps worktree.bgIsolation none and the status line', () => {
    const settings = build();
    expect(settings.worktree).toEqual({ bgIsolation: 'none' });
    expect(settings.statusLine).toEqual({
      type: 'command',
      command: `"${paths.launcher.replaceAll('\\', '/')}" statusline`,
    });
  });

  it('no token, key or command text anywhere in the JSON', () => {
    const settings = build({
      remotes: [
        { name: 'origin', url: `https://x-access-token:${SECRET}@github.com/acme/acme-app.git` },
        { name: 'mirror', url: `https://gitlab.com/acme/acme-app.git?private_token=${SECRET}` },
      ],
    });
    const text = JSON.stringify(settings);
    expect(text).not.toContain(SECRET);
    expect(text).not.toMatch(/ORCHTOPUS_GUARD_TOKEN":"[^"]/);
    expect(text).not.toMatch(/"port"|api-key|hook-sess|BEGIN [A-Z ]*KEY/);
    // Command text from the project rules stays in context.json, never in the settings.
    expect(text).not.toContain('acme-db');
    expect(text).not.toContain(paths.decisionKeyFile.replaceAll('\\', '\\\\'));
  });
});

describe('hookInvocation', () => {
  it('refuses a system folder that is not a drive path', () => {
    expect(() => hookInvocation(paths, '\\Windows')).toThrow(/drive path/);
    expect(() => hookInvocation(paths, '\\\\host\\share')).toThrow(/drive path/);
  });

  it('refuses a launcher path the status line shell cannot quote', () => {
    const broken = { ...paths, launcher: 'C:\\data "x"\\bin\\orchtopus-hook.cmd' };
    expect(() => hookInvocation(broken, 'C:\\Windows')).toThrow(/launcher/);
  });

  it.each(['&', '(', ')', '^', '%', '|', '<', '>', '$', '`'])(
    'refuses a launcher path with %s and names the character',
    (char) => {
      const broken = { ...paths, launcher: `C:\\Users\\acme${char}dev\\Orchtopus\\bin\\hook.cmd` };
      expect(() => hookInvocation(broken, 'C:\\Windows')).toThrow(
        new RegExp(`data folder.*"${char.replace(/[$^()|]/g, '\\$&')}"`),
      );
    },
  );

  it('accepts a launcher path with spaces, dots, dashes and non-Latin letters', () => {
    const fine = { ...paths, launcher: 'C:\\Users\\acme-é O.-test\\Orchtopus\\bin\\hook.cmd' };
    expect(hookInvocation(fine, 'C:\\Windows').args('state')).toEqual([
      '/d',
      '/c',
      fine.launcher,
      'state',
    ]);
  });
});

describe('writeSessionFiles', () => {
  const block = {
    version: '1.0.0',
    body: 'Work on {{branch}}. Do not push to {{defaultBranch}}.\n',
  };

  const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

  it('writeSessionFiles writes the four files and overwrites them', async () => {
    const files = sessionFiles(paths, 'sess-1');
    const first = await writeSessionFiles(paths, {
      ...input(),
      instruction: block,
      branch: 'upload-fix',
      defaultBranch: 'main',
    });
    expect(first).toEqual({
      settings: files.settings,
      systemPrompt: files.systemPrompt,
      context: files.context,
      modsAllowed: files.modsAllowed,
    });
    expect(readJson(files.settings)).toEqual(buildSessionSettings(paths, input()));
    expect(readFileSync(files.systemPrompt, 'utf8')).toBe(
      'Work on upload-fix. Do not push to main.\n',
    );
    expect(readJson(files.modsAllowed)).toEqual({
      v: 1,
      mods: [{ id: 'acme-lint@acme-market', patterns: ['tool.call'] }],
    });

    await writeSessionFiles(paths, {
      ...input({
        projectName: 'acme-web',
        remotes: [],
        allowedMods: [],
        protectedBranches: ['develop'],
      }),
      instruction: block,
      branch: 'report-export',
      defaultBranch: 'develop',
    });
    const again = readJson(files.settings) as ClaudeSettings;
    expect(again.autoMode.environment[1]).toBe('Source control: acme-web has no git remote.');
    expect(readFileSync(files.systemPrompt, 'utf8')).toBe(
      'Work on report-export. Do not push to develop.\n',
    );
    expect(readJson(files.modsAllowed)).toEqual({ v: 1, mods: [] });
    expect(readJson(files.context)).toMatchObject({ protectedBranches: ['develop'] });
  });

  it('context.json holds home, dataDir, ruleSettings and the accepted project rules', async () => {
    const files = sessionFiles(paths, 'sess-1');
    await writeSessionFiles(paths, {
      ...input(),
      instruction: block,
      branch: 'upload-fix',
      defaultBranch: 'main',
    });
    expect(readJson(files.context)).toEqual({
      v: 1,
      worktree: 'C:\\work\\acme-app\\.claude\\worktrees\\upload-fix',
      projectId: 'acme-app',
      protectedBranches: ['main'],
      gitExe: 'C:\\Program Files\\Git\\cmd\\git.exe',
      hooksDir: paths.noHooksDir,
      home: 'C:\\Users\\demo',
      dataDir: paths.root,
      ruleSettings: { disabled: [], enabled: [], exemptRegenerable: true },
      projectRules: [RULE],
    });
  });

  it('refuses an unsafe session id', async () => {
    await expect(
      writeSessionFiles(paths, {
        ...input({ sessionId: '../x' }),
        instruction: block,
        branch: 'upload-fix',
        defaultBranch: 'main',
      }),
    ).rejects.toThrow(/session id/);
  });

  it('writes settings.json last: a failed earlier write leaves no new settings', async () => {
    const files = sessionFiles(paths, 'sess-1');
    // A folder where mods-allowed.json should go makes that write fail.
    mkdirSync(files.modsAllowed, { recursive: true });
    await expect(
      writeSessionFiles(paths, {
        ...input(),
        instruction: block,
        branch: 'upload-fix',
        defaultBranch: 'main',
      }),
    ).rejects.toThrow();
    expect(existsSync(files.settings)).toBe(false);
    expect(existsSync(files.context)).toBe(true);
  });
});

describe('golden file', () => {
  it('settings for acme-app on 2.1.332 equals golden/settings-2.1.332.json', async () => {
    const fixed = resolveDataPaths({
      env: {},
      appData: 'C:\\Users\\demo\\AppData\\Roaming',
    });
    const settings = buildSessionSettings(fixed, {
      ...input(),
      launcher: hookInvocation(fixed, 'C:\\Windows'),
      dataDir: fixed.root,
    });
    // Prettier-formatted, so `npm run lint` (prettier --check) and the snapshot agree.
    const golden = join(import.meta.dirname, 'golden', 'settings-2.1.332.json');
    const text = await format(JSON.stringify(settings), {
      ...(await resolveConfig(golden)),
      filepath: golden,
    });
    await expect(text).toMatchFileSnapshot('golden/settings-2.1.332.json');
  });
});

describe('checkDataFolderPath', () => {
  const TEXT_END = 'Move the data folder to a path without & ( ) ^ % | < > $ or `.';

  it.each(['&', '(', ')', '^', '%', '|', '<', '>', '$', '`'])(
    'returns the Move-the-data-folder text for %s',
    (char) => {
      const inState = {
        ...paths,
        launcher: `C:/Users/acme${char}dev/Orchtopus/bin/hook.cmd`,
      };
      const message = checkDataFolderPath(inState);
      expect(message).toContain(`contains "${char}"`);
      expect(message?.endsWith(TEXT_END)).toBe(true);
      // The data folder itself is checked as well, not only the launcher in the state folder.
      const inData = { ...paths, root: `C:/Users/acme${char}dev/Orchtopus` };
      expect(checkDataFolderPath(inData)).toContain(`contains "${char}"`);
    },
  );

  it('returns null for a normal path', () => {
    expect(checkDataFolderPath(paths)).toBeNull();
    const spaced = {
      ...paths,
      root: 'C:/Users/acme-é O.-test/Orchtopus',
      launcher: 'C:/Users/acme-é O.-test/Orchtopus/bin/hook.cmd',
    };
    expect(checkDataFolderPath(spaced)).toBeNull();
  });

  it('hookInvocation still throws with the same text', () => {
    const broken = { ...paths, launcher: 'C:/Users/acme&dev/Orchtopus/bin/hook.cmd' };
    expect(() => hookInvocation(broken, 'C:/Windows')).toThrow(
      new Error(checkDataFolderPath(broken) ?? 'no text'),
    );
  });
});
