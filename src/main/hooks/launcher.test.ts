import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import { BLOCKING_MODES } from '../base-setup/settings';
import { renderLauncher } from './launcher';

const windows = process.platform === 'win32';

let temp: TempDir;

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
  temp.remove();
});

const EXE = 'C:\\Program Files\\Orchtopus\\Orchtopus.exe';
const HELPER = 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus\\bin\\hook-helper.js';
const SYSTEM_ROOT = 'C:\\Windows';
/** The real system folder, for launchers that run on this machine. */
const LOCAL_SYSTEM_ROOT = process.env['SystemRoot'] ?? 'C:\\Windows';

function missingMessage(exe: string): string {
  return (
    `Orchtopus is not installed at ${exe}, so the Orchtopus hook cannot run. ` +
    'If Orchtopus is updating, try again in a moment; otherwise reinstall it, ' +
    'or start this session without Orchtopus.'
  );
}

function lines(text: string): string[] {
  expect(text.endsWith('\r\n')).toBe(true);
  return text.split('\r\n').slice(0, -1);
}

function render(exePath: string, helperPath = HELPER, systemRoot = SYSTEM_ROOT): string {
  return renderLauncher({ exePath, helperPath, systemRoot });
}

describe('renderLauncher', () => {
  it('renders the fast path, then a fail-closed branch for blocking modes', () => {
    expect(lines(render(EXE))).toEqual([
      '@echo off',
      'setlocal DisableDelayedExpansion',
      `if not exist "${EXE}" goto missing`,
      'if not exist "%~dp0hook-helper.js" goto missing',
      'set ELECTRON_RUN_AS_NODE=1',
      'set NODE_OPTIONS=',
      'set NODE_USE_ENV_PROXY=',
      'set NODE_DEBUG=',
      'set NODE_DEBUG_NATIVE=',
      'set "ERRORLEVEL="',
      `"${EXE}" "%~dp0hook-helper.js" %*`,
      'exit /b %ERRORLEVEL%',
      ':missing',
      'if "%~1"=="pr-block" goto block',
      'if "%~1"=="check" goto block',
      'if "%~1"=="skill-check" goto block',
      'exit /b 0',
      ':block',
      `>&2 echo ${missingMessage(EXE)}`,
      'exit /b 2',
    ]);
  });

  it('blocks exactly pr-block, check and skill-check', () => {
    // A deliberate-change guard: a new blocking mode needs its own runtime test below.
    expect(BLOCKING_MODES).toEqual(['pr-block', 'check', 'skill-check']);
    for (const mode of BLOCKING_MODES) {
      expect(render(EXE)).toContain(`\r\nif "%~1"=="${mode}" goto block\r\n`);
    }
    // ask stays out: a missing helper falls through to the terminal prompt.
    expect(render(EXE)).not.toContain('"ask"');
  });

  it('the missing-exe text names the Orchtopus hook, not the PR block', () => {
    expect(render(EXE)).toContain(
      `\r\n>&2 echo Orchtopus is not installed at ${EXE}, so the Orchtopus hook cannot run. If Orchtopus is updating, try again in a moment; otherwise reinstall it, or start this session without Orchtopus.\r\n`,
    );
  });

  it('escapes cmd special characters in the echoed path', () => {
    const text = render('C:\\a&b^c|d<e>f\\100%\\Orchtopus.exe');
    expect(text).toContain('installed at C:\\a^&b^^c^|d^<e^>f\\100%%\\Orchtopus.exe, so');
    expect(text).toContain('if not exist "C:\\a&b^c|d<e>f\\100%%\\Orchtopus.exe" goto missing');
  });

  it('refers to the helper next to the launcher, never by absolute path', () => {
    const text = render(EXE);
    expect(text).not.toContain(HELPER);
    expect(text).not.toContain('AppData');
  });

  it('doubles % in paths', () => {
    const text = render('C:\\apps\\100%\\%PATH%\\Orchtopus.exe', 'C:\\data\\bin\\hook%1.js');
    expect(text).toContain('if not exist "C:\\apps\\100%%\\%%PATH%%\\Orchtopus.exe" goto missing');
    expect(text).toContain('"%~dp0hook%%1.js"');
  });

  it('writes no chcp line for an ASCII exe path', () => {
    expect(render(EXE)).not.toContain('chcp');
  });

  it('switches to UTF-8 right after @echo off for a non-ASCII exe path', () => {
    const exePath = 'C:\\Users\\demo user é\\Orchtopus\\Orchtopus.exe';
    const text = lines(render(exePath));
    expect(text.slice(0, 2)).toEqual(['@echo off', '"C:\\Windows\\System32\\chcp.com" 65001 >nul']);
    expect(text).toContain(`"${exePath}" "%~dp0hook-helper.js" %*`);
  });

  it('names chcp by an absolute path and doubles % in the system folder', () => {
    const text = render('C:\\Users\\demo é\\Orchtopus.exe', HELPER, 'D:\\Win 100%');
    expect(text).toContain('\r\n"D:\\Win 100%%\\System32\\chcp.com" 65001 >nul\r\n');
  });

  it('rejects paths with a quote or a line break', () => {
    expect(() => render('C:\\a"b\\x.exe')).toThrow();
    expect(() => render('C:\\a\nb\\x.exe')).toThrow();
    expect(() => render(EXE, HELPER, 'C:\\Win"dows')).toThrow();
    // A relative SystemRoot would make chcp.com searchable from the working folder.
    for (const bad of [
      'Windows',
      '.\\Windows',
      '\\Windows',
      '/Windows',
      '\\\\host\\share',
      '\\\\?\\C:\\Windows',
    ]) {
      expect(() => render(EXE, HELPER, bad), bad).toThrow(/drive path/);
    }
  });
});

/** Writes launcher and helper into <dataDir>\bin\ and returns the launcher path. */
function install(dataDir: string, exePath: string, helperSource: string): string {
  const bin = join(dataDir, 'bin');
  mkdirSync(bin, { recursive: true });
  const helperPath = join(bin, 'hook-helper.js');
  writeFileSync(helperPath, helperSource, 'utf8');
  const launcher = join(bin, 'orchtopus-hook.cmd');
  writeFileSync(launcher, render(exePath, helperPath, LOCAL_SYSTEM_ROOT), 'utf8');
  return launcher;
}

interface RunOptions {
  input?: string;
  mode?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

function runLauncher(
  launcher: string,
  options: RunOptions = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('cmd.exe', ['/d', '/c', launcher, options.mode ?? 'state'], {
    input: options.input ?? '',
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The key under which this process's environment holds `name` (Windows keys ignore case). */
function envKey(name: string): string {
  return Object.keys(process.env).find((key) => key.toUpperCase() === name) ?? name;
}

/** Records what reached the helper into <dataDir>\delivered.json. */
const RECORDING_HELPER = `
const fs = require('node:fs');
const path = require('node:path');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(path.join(__dirname, '..', 'delivered.json'), JSON.stringify({
  argv: process.argv.slice(2),
  stdin,
  runAsNode: process.env.ELECTRON_RUN_AS_NODE,
}));
`;

/** A runtime at a path with a space and a non-ASCII letter (hard link, else a copy). */
function runtimeAt(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'node.exe');
  try {
    linkSync(process.execPath, target);
  } catch {
    copyFileSync(process.execPath, target);
  }
  return target;
}

describe.runIf(windows)('launcher on Windows', () => {
  it('runs the helper and passes its exit code', () => {
    const launcher = install(temp.dir, process.execPath, 'process.exit(3);\n');
    expect(runLauncher(launcher).status).toBe(3);
  });

  it('exits 0 when the helper file is gone', () => {
    const launcher = install(temp.dir, process.execPath, 'process.exit(3);\n');
    rmSync(join(temp.dir, 'bin', 'hook-helper.js'));
    expect(runLauncher(launcher)).toMatchObject({ status: 0, stderr: '' });
  });

  it('exits 0 when the executable is gone', () => {
    const launcher = install(
      temp.dir,
      join(temp.dir, 'missing', 'Orchtopus.exe'),
      'process.exit(3);\n',
    );
    expect(runLauncher(launcher)).toMatchObject({ status: 0, stderr: '' });
  });

  it('works from a data folder named "data dir é"', () => {
    const dataDir = join(temp.dir, 'data dir é');
    const launcher = install(dataDir, process.execPath, RECORDING_HELPER);
    expect(runLauncher(launcher, { input: '{"hook_event_name":"Stop"}' }).status).toBe(0);
    const delivered = JSON.parse(readFileSync(join(dataDir, 'delivered.json'), 'utf8')) as unknown;
    expect(delivered).toEqual({
      argv: ['state'],
      stdin: '{"hook_event_name":"Stop"}',
      runAsNode: '1',
    });
  });

  it('works with an executable path with a space and é', () => {
    const dataDir = join(temp.dir, 'data dir é');
    const exePath = runtimeAt(join(temp.dir, 'demo user é', 'Orchtopus'));
    const launcher = install(dataDir, exePath, RECORDING_HELPER);
    expect(runLauncher(launcher, { input: '{"hook_event_name":"Stop"}' }).status).toBe(0);
    expect(existsSync(join(dataDir, 'delivered.json'))).toBe(true);
    expect(readFileSync(launcher, 'utf8')).toContain('\\System32\\chcp.com" 65001 >nul');
  });

  it('clears the proxy and debug variables before the call', () => {
    const launcher = install(
      temp.dir,
      process.execPath,
      'const e = process.env;\n' +
        'process.stdout.write(JSON.stringify([e.NODE_USE_ENV_PROXY, e.NODE_DEBUG, e.NODE_DEBUG_NATIVE]));\n',
    );
    const result = runLauncher(launcher, {
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', NODE_DEBUG: 'http', NODE_DEBUG_NATIVE: 'x' },
    });
    expect(result).toMatchObject({ status: 0, stdout: '[null,null,null]' });
  });

  describe('fail closed in blocking modes', () => {
    const missingExe = (): string => join(temp.dir, 'bin Ä', 'missing', 'Orchtopus.exe');

    it('pr-block with a missing exe exits 2 and says why and what to do', () => {
      const dataDir = join(temp.dir, 'bin Ä');
      const exe = missingExe();
      const launcher = install(dataDir, exe, 'process.exit(0);\n');
      const result = runLauncher(launcher, { mode: 'pr-block' });
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(missingMessage(exe));
    });

    it('pr-block with a missing helper exits 2', () => {
      const launcher = install(join(temp.dir, 'bin Ä'), process.execPath, 'process.exit(0);\n');
      rmSync(join(temp.dir, 'bin Ä', 'bin', 'hook-helper.js'));
      const result = runLauncher(launcher, { mode: 'pr-block' });
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(missingMessage(process.execPath));
    });

    it('check with a missing helper exits 2', () => {
      const launcher = install(join(temp.dir, 'bin Ä'), process.execPath, 'process.exit(0);\n');
      rmSync(join(temp.dir, 'bin Ä', 'bin', 'hook-helper.js'));
      const result = runLauncher(launcher, { mode: 'check' });
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(missingMessage(process.execPath));
    });

    it('skill-check with a missing exe exits 2', () => {
      const exe = missingExe();
      const launcher = install(join(temp.dir, 'bin Ä'), exe, 'process.exit(0);\n');
      const result = runLauncher(launcher, { mode: 'skill-check' });
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(missingMessage(exe));
    });

    it('ask with a missing exe exits 0', () => {
      const launcher = install(join(temp.dir, 'bin Ä'), missingExe(), 'process.exit(0);\n');
      expect(runLauncher(launcher, { mode: 'ask' })).toMatchObject({ status: 0, stderr: '' });
    });

    it('state and statusline with a missing exe exit 0', () => {
      const launcher = install(join(temp.dir, 'bin Ä'), missingExe(), 'process.exit(0);\n');
      for (const mode of ['state', 'statusline']) {
        expect(runLauncher(launcher, { mode })).toMatchObject({ status: 0, stderr: '' });
      }
    });

    it('statusline with a missing helper exits 0', () => {
      const launcher = install(join(temp.dir, 'bin Ä'), process.execPath, 'process.exit(0);\n');
      rmSync(join(temp.dir, 'bin Ä', 'bin', 'hook-helper.js'));
      expect(runLauncher(launcher, { mode: 'statusline' })).toMatchObject({
        status: 0,
        stderr: '',
      });
    });

    it('NODE_OPTIONS is cleared', () => {
      const launcher = install(
        join(temp.dir, 'bin Ä'),
        process.execPath,
        "process.stdout.write(process.env.NODE_OPTIONS ?? '');\n",
      );
      const result = runLauncher(launcher, {
        mode: 'pr-block',
        env: { ...process.env, NODE_OPTIONS: '--require=./missing.js' },
      });
      expect(result).toMatchObject({ status: 0, stdout: '' });
    });

    it("the helper's exit code passes through", () => {
      const launcher = install(join(temp.dir, 'bin Ä'), process.execPath, 'process.exit(2);\n');
      // stderr stays empty: this 2 is the helper's, not the fail-closed branch's.
      expect(runLauncher(launcher, { mode: 'pr-block' })).toMatchObject({
        status: 2,
        stderr: '',
      });
    });

    it('an ERRORLEVEL variable in the environment does not hide the helper exit code', () => {
      const launcher = install(join(temp.dir, 'bin Ä'), process.execPath, 'process.exit(2);\n');
      const result = runLauncher(launcher, {
        mode: 'pr-block',
        env: { ...process.env, ERRORLEVEL: '0' },
      });
      expect(result).toMatchObject({ status: 2, stderr: '' });
    });

    it('a planted chcp.bat in the working folder or in PATH never runs', () => {
      const exe = join(temp.dir, 'demo user é', 'Orchtopus.exe');
      const launcher = install(join(temp.dir, 'bin Ä'), exe, 'process.exit(0);\n');
      const plant = (dir: string): void => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'chcp.bat'), '@echo planted>"%~dp0marker.txt"\r\n@exit /b 0\r\n');
      };
      const cwd = join(temp.dir, 'project');
      const pathDir = join(temp.dir, 'on-path');
      plant(cwd);
      plant(pathDir);
      // Without NoDefaultCurrentDirectoryInExePath cmd searches the working folder first.
      const env: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => key.toUpperCase() !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH',
        ),
      );
      const pathKey = envKey('PATH');
      env[pathKey] = `${pathDir};${process.env[pathKey] ?? ''}`;
      const result = runLauncher(launcher, { mode: 'pr-block', env, cwd });
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(missingMessage(exe));
      expect(existsSync(join(cwd, 'marker.txt'))).toBe(false);
      expect(existsSync(join(pathDir, 'marker.txt'))).toBe(false);
    });

    it('fails closed with an ASCII missing exe path too', () => {
      const exe = join(temp.dir, 'missing', 'Orchtopus.exe');
      const launcher = install(join(temp.dir, 'bin Ä'), exe, 'process.exit(0);\n');
      const result = runLauncher(launcher, { mode: 'pr-block' });
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(missingMessage(exe));
    });
  });
});
