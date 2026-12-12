// The per-session files (spec section 5; M2 spec 2.1, 2.3, 2.5): `settings.json` (the
// --settings file), `system-prompt.md`, `context.json` (read by the hook helper's `classify`)
// and `mods-allowed.json` (read by the guard). All four live in <state>\sessions\<id>\, keep
// that path for the session's whole life and are rewritten on every app start, so an app update
// changes their contents but never their place.
//
// Hooks run in exec form through cmd.exe, because Claude Code cannot spawn a .cmd without a
// shell (check T6). cmd.exe is named by its full System32 path: a bare name would be looked up in
// the session's working folder first, which is the user's repository.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionFiles, type DataPaths } from '../data-folder';
import type { RemoteInfo } from '../git/repo-info';
import { stripCredentials } from '../git/remote-url';
import { writeFileAtomic } from '../fs-atomic';
import { requireSystemRoot, systemRootDir } from '../system-root';
import { HOOK_TIMEOUT_S } from '../timings';
import { assertSupportedClaudeVersion } from '../../shared/claude-version';
import type { RuleDef, RuleSettings } from '../../shared/detector/types';
import { renderTemplate, type BuildingBlock } from './building-blocks';
import { denyRules } from './deny-rules';
import type { AllowedMod } from './fallback-c';

export type HookMode = 'state' | 'statusline' | 'pr-block' | 'ask' | 'check' | 'skill-check';

/**
 * Modes whose hook must not pass silently: the launcher fails closed for them, so a dangerous
 * command is blocked while the helper is missing. `ask` stays out: without the helper a
 * permission falls through to Claude Code's own terminal prompt.
 */
export const BLOCKING_MODES: readonly HookMode[] = ['pr-block', 'check', 'skill-check'];

export interface HookInvocation {
  command: string;
  args: (mode: HookMode) => string[];
  /** The statusLine command line; Claude Code runs it through a shell. */
  statusLine: string;
}

export interface CommandHook {
  type: 'command';
  command: string;
  args: string[];
  /** Seconds. Left out on async hooks: Claude Code does not enforce it there (hooks docs). */
  timeout?: number;
  async?: true;
  onFailure?: 'block';
}

export interface HookGroup {
  matcher?: string;
  hooks: CommandHook[];
}

export interface ClaudeSettings {
  permissions: { allow: string[]; deny: string[]; disableBypassPermissionsMode: 'disable' };
  autoMode: { environment: string[] };
  worktree: { bgIsolation: 'none' };
  statusLine: { type: 'command'; command: string };
  hooks: Record<string, HookGroup[]>;
  disableAllHooks: false;
  env: Record<string, string>;
  /** Fallback C (spec 2.4): mods turned off for this session; left out when none are. */
  enabledPlugins?: Record<string, false>;
}

export interface SessionSettingsInput {
  launcher: HookInvocation;
  remotes: readonly RemoteInfo[];
  projectName: string;
  /** The deny rule for the user's SSH key folder (check T5). */
  denyHomeSsh: string;
  sessionId: string;
  /** The installed Claude Code version; a known one below the floor is refused; null = not read yet. */
  claudeVersion: string | null;
  /** The user's home folder: the deny rules use the home-relative form under it. */
  home: string;
  /** Claude Code's user config folder (CLAUDE_CONFIG_DIR, default ~/.claude); deny rules cover it. */
  claudeConfigDir: string;
  /** The project's "always allow" rules (spec 2.6). */
  projectAllowRules: readonly string[];
  /** Fallback C: plugin ids turned off for this session (spec 2.4). */
  disabledPluginIds: readonly string[];
  worktree: string;
  projectId: string;
  protectedBranches: readonly string[];
  /** The git executable the app resolved at start (spec 3.4). */
  gitExe: string;
  /** The data folder. */
  dataDir: string;
  /** The project's rule switches. */
  ruleSettings: RuleSettings;
  /** The accepted project danger rules, copied at start. */
  projectRules: readonly RuleDef[];
  /** Deciding mods the guard admits (fallback C). */
  allowedMods: readonly AllowedMod[];
}

/** `<state>\sessions\<id>\context.json`, read by the hook helper (`classify-port.ts`). */
export interface SessionContextFile {
  v: 1;
  worktree: string;
  projectId: string;
  protectedBranches: string[];
  gitExe: string;
  /** The empty hooks folder the git runner points `core.hooksPath` at. */
  hooksDir: string;
  home: string;
  dataDir: string;
  ruleSettings: RuleSettings;
  projectRules: RuleDef[];
}

/** `<state>\sessions\<id>\mods-allowed.json`, read by the guard's `plugin.register`. */
export interface ModsAllowedFile {
  v: 1;
  mods: AllowedMod[];
}

export interface SessionFilesInput extends SessionSettingsInput {
  instruction: BuildingBlock;
  branch: string;
  defaultBranch: string;
}

/** Check T5: the home-relative form denies both the Read tool and `cat` through a shell. */
export const DEFAULT_SSH_DENY = 'Read(~/.ssh/**)';

/**
 * Variables that switch hooks off (safe, bare or restricted mode). A settings `env` block in the
 * user, project or local settings writes into the process environment, and `env` follows settings
 * precedence, so the same names emptied here (--settings wins) cancel them. An empty value counts
 * as unset. `child-env.ts` drops the same names from the inherited environment.
 * CLAUDE_CODE_PERSONAL_HOOKS_OFF and CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG are not in the public
 * env-vars docs; they come from the strings of the installed CLI 2.1.332 binary.
 */
export const HOOK_OFF_ENV = [
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_SAFE_MODE',
  'CLAUDE_CODE_PERSONAL_HOOKS_OFF',
  'CLAUDE_CODE_RESTRICTED',
  'CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG',
] as const;

/** State events (spec 2.1): async, no timeout, no onFailure. `MessageDisplay` is the heartbeat. */
export const STATE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'SessionEnd',
  'Notification',
  'MessageDisplay',
] as const;

/**
 * Environment of the session (spec 2.3, 2.5). The marker names the session and the state folder;
 * no port or token, as every mod and Bash child can read `env`. The guard names of the spike are
 * written as '' so the shared background service's values never leak in (EV-I17).
 * CLAUDE_CODE_PLUGIN_DIR_WATCH=0 keeps the guard loaded at start in use (T2).
 */
const BLANKED_GUARD_ENV = [
  'ORCHTOPUS_GUARD_URL',
  'ORCHTOPUS_GUARD_TOKEN',
  'ORCHTOPUS_GUARD_LAYERS',
];

/** M1's timeout for the local-only modes (PR block on MCP tools, skill-check). */
const LOCAL_CHECK_TIMEOUT_S = 10;
const SHELL_MATCHER = 'Bash|PowerShell';
const EDIT_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit';
const MCP_MATCHER = 'mcp__.*';

function systemExe(systemRoot: string, name: string): string {
  return join(requireSystemRoot(systemRoot), 'System32', name);
}

/**
 * What is wrong with the state and data folder paths for the hook command line, or null when
 * they work. cmd /c drops the quotes around a path that holds & ( ) and splits the line there,
 * and it expands %name% even inside quotes; the status line shell expands $ and backticks. A
 * broken pr-block hook (onFailure: block) would block every shell call, so such a path is
 * refused. The launcher lives in the state folder, so its path covers the state folder.
 */
export function checkDataFolderPath(paths: DataPaths): string | null {
  for (const path of [paths.launcher, paths.root]) {
    const special = /[&()^%|<>$`]/.exec(path);
    if (special) {
      return (
        `The data folder path contains "${special[0]}", which the hook command line cannot carry. ` +
        'Move the data folder to a path without & ( ) ^ % | < > $ or `.'
      );
    }
  }
  return null;
}

/** How every hook and the status line call the launcher at <data>\bin\ (check T6). */
export function hookInvocation(
  paths: DataPaths,
  systemRoot: string = systemRootDir(),
): HookInvocation {
  if (/["\r\n\0]/.test(paths.launcher)) {
    throw new Error('the launcher path cannot be written into a command line');
  }
  const problem = checkDataFolderPath(paths);
  if (problem !== null) throw new Error(problem);
  return {
    command: systemExe(systemRoot, 'cmd.exe'),
    args: (mode) => ['/d', '/c', paths.launcher, mode],
    statusLine: `"${paths.launcher.replaceAll('\\', '/')}" statusline`,
  };
}

function environmentLine(projectName: string, remotes: readonly RemoteInfo[]): string {
  if (remotes.length === 0) return `Source control: ${projectName} has no git remote.`;
  const urls = remotes.map((remote) => stripCredentials(remote.url)).join(', ');
  return `Source control: the git remotes of ${projectName} are ${urls}; pushing this session's own feature branch there is routine.`;
}

function sessionEnv(paths: DataPaths, sessionId: string): Record<string, string> {
  return {
    ...Object.fromEntries(HOOK_OFF_ENV.map((name) => [name, ''])),
    CLAUDE_CODE_PLUGIN_DIR_WATCH: '0',
    ORCHTOPUS_SESSION: sessionId,
    ORCHTOPUS_STATE: paths.stateRoot,
    ...Object.fromEntries(BLANKED_GUARD_ENV.map((name) => [name, ''])),
  };
}

/** The hook table of spec 2.1. */
function sessionHooks(launcher: HookInvocation): Record<string, HookGroup[]> {
  const hook = (mode: HookMode, extra: Partial<CommandHook> = {}): CommandHook => ({
    type: 'command',
    command: launcher.command,
    args: launcher.args(mode),
    ...extra,
  });
  // No timeout on async hooks: Claude Code does not enforce it there
  // (https://code.claude.com/docs/en/hooks, common fields and Timeouts).
  const state = (): HookGroup => ({ hooks: [hook('state', { async: true })] });
  const blocking = (mode: HookMode, timeout: number): CommandHook =>
    hook(mode, { timeout, onFailure: 'block' });
  const hooks: Record<string, HookGroup[]> = {};
  for (const event of STATE_HOOK_EVENTS) hooks[event] = [state()];
  // No onFailure: a failed ask hook leaves the terminal prompt in place.
  hooks['PermissionRequest'] = [{ hooks: [hook('ask', { timeout: HOOK_TIMEOUT_S })] }];
  hooks['PreToolUse']?.push(
    { matcher: SHELL_MATCHER, hooks: [blocking('check', HOOK_TIMEOUT_S)] },
    { matcher: EDIT_MATCHER, hooks: [blocking('check', HOOK_TIMEOUT_S)] },
    { matcher: MCP_MATCHER, hooks: [blocking('pr-block', LOCAL_CHECK_TIMEOUT_S)] },
  );
  // Written on every M2 session: they start only on the version floor or later (spec 2.1).
  hooks['PreSkillShellCommand'] = [
    { matcher: SHELL_MATCHER, hooks: [blocking('skill-check', LOCAL_CHECK_TIMEOUT_S)] },
  ];
  hooks['PermissionDenied'] = [state()];
  return hooks;
}

export function buildSessionSettings(
  paths: DataPaths,
  input: SessionSettingsInput,
): ClaudeSettings {
  // A known version below the floor is refused here too. `null` (not read yet: the app rewrites
  // the files before it reads the CLI version at start) is left to the session service, which
  // gates the version before every start (the `supported` check) and every resume
  // (gateClaudeVersion), so no session runs on these files with an unknown version.
  if (input.claudeVersion !== null) assertSupportedClaudeVersion(input.claudeVersion);
  const settings: ClaudeSettings = {
    permissions: {
      allow: [...input.projectAllowRules],
      deny: denyRules({
        paths,
        home: input.home,
        claudeConfigDir: input.claudeConfigDir,
        denyHomeSsh: input.denyHomeSsh,
      }),
      // Bypass mode would skip every hold (EV-I16).
      disableBypassPermissionsMode: 'disable',
    },
    autoMode: { environment: ['$defaults', environmentLine(input.projectName, input.remotes)] },
    worktree: { bgIsolation: 'none' },
    statusLine: { type: 'command', command: input.launcher.statusLine },
    hooks: sessionHooks(input.launcher),
    // Settings precedence is managed > command line (--settings) > local > project > user, and a
    // scalar key takes the value of the highest scope (settings docs, checked 2026-11-30). So this
    // overrides a disableAllHooks: true in the user's own settings. Without it the PR block and
    // every state signal would be off. The cost: the user's own hooks run again inside Orchtopus
    // sessions; the setup check and the start hints say so (hooks-disabled). Only managed
    // settings can still turn hooks off.
    disableAllHooks: false,
    env: sessionEnv(paths, input.sessionId),
    // crossSessionInbound stays unset (spec 2.5, EV-I4).
  };
  if (input.disabledPluginIds.length > 0) {
    settings.enabledPlugins = Object.fromEntries(
      input.disabledPluginIds.map((id) => [id, false] as const),
    );
  }
  return settings;
}

function sessionContext(paths: DataPaths, input: SessionSettingsInput): SessionContextFile {
  return {
    v: 1,
    worktree: input.worktree,
    projectId: input.projectId,
    protectedBranches: [...input.protectedBranches],
    gitExe: input.gitExe,
    hooksDir: paths.noHooksDir,
    home: input.home,
    dataDir: input.dataDir,
    ruleSettings: input.ruleSettings,
    projectRules: [...input.projectRules],
  };
}

const jsonText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Writes the four files of `input.sessionId`, each with temp file and rename (writeFileAtomic),
 * so a session that reads one sees the old or the new one. settings.json comes last: a failed
 * write before it leaves the session on its old settings, never on new settings whose context
 * or mods list is missing.
 */
export async function writeSessionFiles(
  paths: DataPaths,
  input: SessionFilesInput,
): Promise<{ settings: string; systemPrompt: string; context: string; modsAllowed: string }> {
  const files = sessionFiles(paths, input.sessionId);
  const settings = buildSessionSettings(paths, input);
  const prompt = renderTemplate(input.instruction.body, {
    branch: input.branch,
    defaultBranch: input.defaultBranch,
  });
  const modsAllowed: ModsAllowedFile = { v: 1, mods: input.allowedMods.map((m) => ({ ...m })) };
  await mkdir(files.dir, { recursive: true });
  await writeFileAtomic(files.systemPrompt, prompt);
  await writeFileAtomic(files.context, jsonText(sessionContext(paths, input)));
  await writeFileAtomic(files.modsAllowed, jsonText(modsAllowed));
  await writeFileAtomic(files.settings, jsonText(settings));
  return {
    settings: files.settings,
    systemPrompt: files.systemPrompt,
    context: files.context,
    modsAllowed: files.modsAllowed,
  };
}
