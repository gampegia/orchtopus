import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { systemRootDir } from '../system-root';
import { DEV_AUMID, DEV_CLSID, PROD_AUMID, PROD_CLSID } from './identity';
import {
  defaultRunTool,
  resetRegistration,
  type RegistrationDeps,
  type ResetResult,
  type ToolResult,
} from './registration';

let root = '';
let startMenu = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'registration-'));
  startMenu = join(root, 'Programs');
  mkdirSync(startMenu);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Setup {
  events: string[];
  tools: { file: string; args: string[] }[];
  deps: RegistrationDeps;
}

/** `shortcuts` maps a file name in the Start Menu folder to the AUMID inside it. */
function setup(options: {
  packaged?: boolean;
  shortcuts?: Record<string, string>;
  run?: (args: string[]) => ToolResult;
  startMenuDir?: string;
  systemRoot?: string;
}): Setup {
  const events: string[] = [];
  const tools: Setup['tools'] = [];
  const shortcuts = options.shortcuts ?? {};
  for (const name of Object.keys(shortcuts)) writeFileSync(join(startMenu, name), 'x');
  const deps: RegistrationDeps = {
    packaged: options.packaged ?? true,
    startMenuDir: options.startMenuDir ?? startMenu,
    systemRoot: options.systemRoot ?? 'C:\\Windows',
    closeToasts: () => events.push('close'),
    markReset: () => events.push('reset'),
    removeFile: async (path) => {
      events.push('remove');
      await rm(path);
    },
    readShortcut: (path) => {
      const name = path.slice(startMenu.length + 1);
      const aumid = shortcuts[name];
      if (aumid === 'throw') throw new Error('not a shortcut');
      return { appUserModelId: aumid };
    },
    runTool: (file, args) => {
      events.push('tool');
      tools.push({ file, args });
      return Promise.resolve(options.run?.(args) ?? { code: 0, output: '' });
    },
  };
  return { events, tools, deps };
}

/** The reason of a failed result; fails the test for an ok one. */
function failureReason(result: ResetResult): string {
  expect(result.ok).toBe(false);
  return result.ok ? '' : result.reason;
}

const keyOf = (clsid: string): string => `HKCU\\Software\\Classes\\CLSID\\${clsid}`;

describe('resetRegistration', () => {
  it('closes our toasts before it removes anything', async () => {
    const { deps, events } = setup({ shortcuts: { 'Orchtopus.lnk': PROD_AUMID } });
    await expect(resetRegistration(deps)).resolves.toEqual({ ok: true });
    expect(events).toEqual(['reset', 'close', 'remove', 'tool']);
  });

  it('deletes only shortcuts whose AppUserModelID is ours', async () => {
    const { deps } = setup({
      shortcuts: {
        'Orchtopus.lnk': PROD_AUMID,
        'Other.lnk': 'com.example.acme-app',
        'Dev.lnk': DEV_AUMID,
        'Broken.lnk': 'throw',
        'NoId.lnk': '',
        // Our AUMID, but not a shortcut by name: the .lnk filter must keep it.
        'notes.txt': PROD_AUMID,
      },
    });
    await resetRegistration(deps);
    expect(existsSync(join(startMenu, 'Orchtopus.lnk'))).toBe(false);
    for (const kept of ['Other.lnk', 'Dev.lnk', 'Broken.lnk', 'NoId.lnk', 'notes.txt']) {
      expect(existsSync(join(startMenu, kept)), kept).toBe(true);
    }
  });

  it('runs reg.exe delete for our CLSID key through the injected tool', async () => {
    const { deps, tools } = setup({});
    await resetRegistration(deps);
    expect(tools[0]).toEqual({
      file: join('C:\\Windows', 'System32', 'reg.exe'),
      args: ['delete', keyOf(PROD_CLSID), '/f'],
    });
  });

  it("leaves the notification settings key alone: it holds the user's choices", async () => {
    const { deps, tools } = setup({ shortcuts: { 'Orchtopus.lnk': PROD_AUMID } });
    await resetRegistration(deps);
    const text = tools.map((tool) => tool.args.join(' ')).join('\n');
    expect(text).not.toContain('Notifications');
    expect(text).not.toContain(PROD_AUMID);
    expect(tools.every((tool) => tool.args[0] === 'delete' || tool.args[0] === 'query')).toBe(true);
    expect(tools.every((tool) => tool.args[1]?.startsWith(keyOf('')))).toBe(true);
  });

  it('is ok when the shortcut folder, the shortcut or the key is missing', async () => {
    const noFolder = setup({ startMenuDir: join(root, 'does-not-exist') });
    // reg.exe delete fails for a missing key, and the follow-up query says it is not there.
    noFolder.deps.runTool = (file, args) => {
      noFolder.tools.push({ file, args });
      return Promise.resolve({ code: 1, output: 'The system was unable to find the key' });
    };
    await expect(resetRegistration(noFolder.deps)).resolves.toEqual({ ok: true });
    expect(noFolder.tools.map((tool) => tool.args[0])).toEqual(['delete', 'query']);
  });

  it('gives a plain reason when the tool fails and the key is still there', async () => {
    const { deps } = setup({
      run: (args) =>
        args[0] === 'delete' ? { code: 5, output: 'Access is denied.' } : { code: 0, output: '' },
    });
    const result = await resetRegistration(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('exit code 5');
      expect(result.reason).not.toContain('Access is denied');
      expect(result.reason).not.toContain(PROD_CLSID);
    }
  });

  it('gives a plain reason when the tool cannot start', async () => {
    const { deps } = setup({});
    deps.runTool = () => Promise.reject(new Error('spawn failed'));
    const result = await resetRegistration(deps);
    expect(failureReason(result)).toContain('spawn failed');
  });

  it('gives a reason when a shortcut cannot be deleted', async () => {
    const { deps } = setup({ shortcuts: { 'Orchtopus.lnk': PROD_AUMID } });
    deps.removeFile = () => Promise.reject(new Error('file is in use'));
    const result = await resetRegistration(deps);
    expect(failureReason(result)).toContain('file is in use');
  });

  it('never touches the production values in a dev run', async () => {
    const { deps, tools } = setup({
      packaged: false,
      shortcuts: { 'Orchtopus.lnk': PROD_AUMID, 'Electron.lnk': DEV_AUMID },
    });
    await expect(resetRegistration(deps)).resolves.toEqual({ ok: true });
    expect(existsSync(join(startMenu, 'Orchtopus.lnk'))).toBe(true);
    expect(existsSync(join(startMenu, 'Electron.lnk'))).toBe(false);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.args).toEqual(['delete', keyOf(DEV_CLSID), '/f']);
    expect(JSON.stringify(tools)).not.toContain(PROD_CLSID);
  });
});

describe('systemRoot', () => {
  it('refuses an unchecked %SystemRoot% and runs no tool', async () => {
    for (const systemRoot of ['Windows', '\\\\server\\share', '']) {
      const { deps, tools } = setup({ systemRoot });
      const result = await resetRegistration(deps);
      expect(result.ok, systemRoot).toBe(false);
      expect(tools, systemRoot).toEqual([]);
    }
  });

  it('defaults to the checked system folder', async () => {
    const { deps, tools } = setup({});
    delete deps.systemRoot;
    await expect(resetRegistration(deps)).resolves.toEqual({ ok: true });
    expect(tools[0]?.file.toLowerCase()).toMatch(/^[a-z]:\\.*\\system32\\reg\.exe$/);
  });
});

describe('defaultRunTool', () => {
  it('refuses a program outside System32, so a reset that never ran is not reported as ok', async () => {
    const reg = win32.join(systemRootDir(), 'System32', 'reg.exe');
    await expect(defaultRunTool(join(root, 'reg.exe'), [])).rejects.toThrow(
      `spawnFile: the file of "reg" must be ${reg}.`,
    );
  });

  it.runIf(process.platform === 'win32')(
    'resolves with the exit code of the real reg.exe that ran and failed',
    async () => {
      const reg = win32.join(systemRootDir(), 'System32', 'reg.exe');
      const result = await defaultRunTool(reg, ['query', 'HKCU\\Software\\acme-app-no-such-key']);
      expect(result.code).toBe(1);
    },
  );
});
