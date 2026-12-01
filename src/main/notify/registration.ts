// Reset notification registration (spec 4.5, research EV-N2/N7). Electron writes a Start Menu
// shortcut and an HKCU COM class when the first toast shows; this removes both, so the next start
// writes them again. It never touches `HKCU\...\Notifications\Settings\<aumid>`: that key holds
// the user's own choices (banners, sounds, Do Not Disturb), not ours.
//
// The default `runTool` spawns `reg.exe`, so this file imports node:child_process. Task 17's
// lint rule against direct child_process imports names this file as an exception until Task 20b
// moves it onto the process registry.
import { execFile } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { notificationIdentity } from './identity';

export interface ToolResult {
  /** The exit code; a tool that was killed or timed out reports a non-zero code. */
  code: number;
  /** stdout and stderr together, for the reason shown to the user. */
  output: string;
}

export interface RegistrationDeps {
  /** True for the installed app, false for a dev run: each resets only its own values. */
  packaged: boolean;
  /** `%APPDATA%\Microsoft\Windows\Start Menu\Programs`, where Electron puts the shortcut. */
  startMenuDir: string;
  /** `%SystemRoot%`, checked (see `systemRootDir`). */
  systemRoot: string;
  /** Closes the toasts of this run: they would be orphaned by the removal. */
  closeToasts(): void;
  /** Stops new toasts until the next start (`ToastService.markReset`). */
  markReset(): void;
  /** Electron's `shell.readShortcutLink`; throws for a file that is not a shortcut. */
  readShortcut(path: string): { appUserModelId?: string };
  /** Runs a program with arguments and no shell. Default: `execFile`. */
  runTool?: (file: string, args: string[]) => Promise<ToolResult>;
  /** File names in a folder. Default: `readdir`. */
  listDir?: (dir: string) => Promise<string[]>;
  /** Deletes a file. Default: `rm`. */
  removeFile?: (path: string) => Promise<void>;
}

export type ResetResult = { ok: true } | { ok: false; reason: string };

const TOOL_TIMEOUT_MS = 15_000;
const REASON_LIMIT = 200;
const CLSID_FORMAT = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/;

/** Runs a program without a shell and without a window. Never rejects for a non-zero exit. */
export function defaultRunTool(file: string, args: string[]): Promise<ToolResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: TOOL_TIMEOUT_MS, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim();
        if (error === null) {
          resolve({ code: 0, output });
          return;
        }
        const code = (error as { code?: unknown }).code;
        resolve({ code: typeof code === 'number' ? code : 1, output: output || error.message });
      },
    );
  });
}

function reasonOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, REASON_LIMIT);
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown }).code === 'ENOENT';
}

/** Deletes the shortcuts with our AppUserModelID in the top level of the Start Menu folder. */
async function removeShortcuts(deps: RegistrationDeps, aumid: string): Promise<void> {
  const listDir = deps.listDir ?? ((dir: string) => readdir(dir));
  const removeFile = deps.removeFile ?? ((path: string) => rm(path, { force: true }));
  let names: string[];
  try {
    names = await listDir(deps.startMenuDir);
  } catch (error: unknown) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.lnk')) continue;
    const path = join(deps.startMenuDir, name);
    let id: string | undefined;
    try {
      id = deps.readShortcut(path).appUserModelId;
    } catch {
      // Not readable as a shortcut: not ours to delete.
      continue;
    }
    if (id === aumid) await removeFile(path);
  }
}

/** Removes the HKCU class key of our toast activator; a missing key is fine. */
async function removeClassKey(deps: RegistrationDeps, clsid: string): Promise<ResetResult> {
  // Only our own constant ever reaches reg.exe.
  if (!CLSID_FORMAT.test(clsid))
    return { ok: false, reason: 'The notification identity is invalid.' };
  const runTool = deps.runTool ?? defaultRunTool;
  const reg = join(deps.systemRoot, 'System32', 'reg.exe');
  const key = `HKCU\\Software\\Classes\\CLSID\\${clsid}`;
  const removed = await runTool(reg, ['delete', key, '/f']);
  if (removed.code === 0) return { ok: true };
  // The message for a missing key depends on the Windows language, so ask the key itself.
  const found = await runTool(reg, ['query', key]);
  if (found.code !== 0) return { ok: true };
  return {
    ok: false,
    reason: `Windows would not remove the registry entry: ${removed.output.slice(0, REASON_LIMIT) || `exit code ${String(removed.code)}`}`,
  };
}

/** The target of `POST /v1/notifications/reset`. Never throws. */
export async function resetRegistration(deps: RegistrationDeps): Promise<ResetResult> {
  const identity = notificationIdentity(deps.packaged);
  try {
    // Stop new toasts and close ours first: afterwards Windows has nothing to deliver to.
    deps.markReset();
    deps.closeToasts();
    try {
      await removeShortcuts(deps, identity.aumid);
    } catch (error: unknown) {
      return { ok: false, reason: `Could not remove the Start Menu shortcut: ${reasonOf(error)}` };
    }
    return await removeClassKey(deps, identity.clsid);
  } catch (error: unknown) {
    return { ok: false, reason: `Could not reset the registration: ${reasonOf(error)}` };
  }
}
