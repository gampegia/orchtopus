// The per-session settings file and system prompt file (spec section 5). Both live in
// <data>\sessions\<id>\, keep that path for the session's whole life and are rewritten on every
// app start, so an app update changes their contents but never their place.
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
import { renderTemplate, type BuildingBlock } from './building-blocks';

export type HookMode = 'state' | 'statusline' | 'pr-block';

/** Modes whose hook must not pass silently: the launcher fails closed for them. */
export const BLOCKING_MODES: readonly HookMode[] = ['pr-block'];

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
  permissions: { deny: string[] };
  autoMode: { environment: string[] };
  worktree: { bgIsolation: 'none' };
  statusLine: { type: 'command'; command: string };
  hooks: Record<string, HookGroup[]>;
  disableAllHooks: false;
  env: Record<string, string>;
}

export interface SessionSettingsInput {
  launcher: HookInvocation;
  remotes: readonly RemoteInfo[];
  projectName: string;
  /** The deny rule for the user's SSH key folder (check T5). */
  denyHomeSsh: string;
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
 * as unset. Another lane drops the same names from the inherited environment.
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

export const STATE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'SessionEnd',
  'Notification',
] as const;

const PR_BLOCK_TIMEOUT_S = 10;
const PR_BLOCK_MATCHER = 'Bash|PowerShell';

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

export function buildSessionSettings(input: SessionSettingsInput): ClaudeSettings {
  const { launcher } = input;
  const stateHook = (): CommandHook => ({
    type: 'command',
    command: launcher.command,
    args: launcher.args('state'),
    // No timeout: Claude Code does not enforce it on async command hooks
    // (https://code.claude.com/docs/en/hooks, common fields and Timeouts).
    async: true,
  });
  const hooks: Record<string, HookGroup[]> = {};
  for (const event of STATE_HOOK_EVENTS) hooks[event] = [{ hooks: [stateHook()] }];
  hooks['PreToolUse']?.push({
    matcher: PR_BLOCK_MATCHER,
    hooks: [
      {
        type: 'command',
        command: launcher.command,
        args: launcher.args('pr-block'),
        timeout: PR_BLOCK_TIMEOUT_S,
        onFailure: 'block',
      },
    ],
  });
  return {
    permissions: {
      deny: ['Read(./.env)', 'Read(./.env.*)', 'Read(./secrets/**)', input.denyHomeSsh],
    },
    autoMode: { environment: ['$defaults', environmentLine(input.projectName, input.remotes)] },
    worktree: { bgIsolation: 'none' },
    statusLine: { type: 'command', command: launcher.statusLine },
    hooks,
    // Settings precedence is managed > command line (--settings) > local > project > user, and a
    // scalar key takes the value of the highest scope (settings docs, checked 2026-11-30). So this
    // overrides a disableAllHooks: true in the user's own settings. Without it the PR block and
    // every state signal would be off. The cost: the user's own hooks run again inside Orchtopus
    // sessions; the setup check and the start hints say so (hooks-disabled). Only managed
    // settings can still turn hooks off.
    disableAllHooks: false,
    env: Object.fromEntries(HOOK_OFF_ENV.map((name) => [name, ''])),
  };
}

/** Temp file and rename, so a session that reads the file sees the old or the new one. */
async function replaceText(file: string, text: string): Promise<void> {
  await writeFileAtomic(file, text);
}

export async function writeSessionFiles(
  paths: DataPaths,
  sessionId: string,
  input: SessionFilesInput,
): Promise<{ settings: string; systemPrompt: string }> {
  const files = sessionFiles(paths, sessionId);
  const settings = buildSessionSettings(input);
  const prompt = renderTemplate(input.instruction.body, {
    branch: input.branch,
    defaultBranch: input.defaultBranch,
  });
  await mkdir(files.dir, { recursive: true });
  await replaceText(files.settings, `${JSON.stringify(settings, null, 2)}\n`);
  await replaceText(files.systemPrompt, prompt);
  return { settings: files.settings, systemPrompt: files.systemPrompt };
}
