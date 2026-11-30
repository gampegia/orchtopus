// The launcher <data>\bin\orchtopus-hook.cmd that every hook and the status line call (spec
// section 5, check T6). It runs the helper next to it with the Orchtopus executable in Node mode.
// When either is gone it fails closed in blocking modes (BLOCKING_MODES: exit 2 with a line on
// stderr, so the PR block never passes silently) and exits 0 in all other modes. While the
// executable is missing (an uninstall, or an update that moves the install folder) every call of a
// blocking hook is blocked until Orchtopus is back; the launcher cannot tell the two apart.
// NODE_OPTIONS is cleared before the call, so a session cannot inject --require into the
// executable in Node mode.
//
// cmd.exe reads a batch file in the OEM code page, so UTF-8 text in it breaks on a non-ASCII
// path. The helper is therefore named through %~dp0 (the launcher's own folder, expanded by cmd
// itself), and only when the executable path is not ASCII the file switches to UTF-8 first; an
// ASCII path gets no chcp, which keeps the call fast.
import { basename } from 'node:path';
import { BLOCKING_MODES } from '../base-setup/settings';

export interface LauncherInput {
  exePath: string;
  /** The helper bundle; it must live in the launcher's folder. Only its file name is used. */
  helperPath: string;
}

/** `%` would start a variable inside a batch file; doubled, it stays a literal. */
function escapePercent(text: string): string {
  return text.replaceAll('%', '%%');
}

/** `^ & | < >` would end or redirect an unquoted echo; a caret makes each a literal. */
function escapeEcho(text: string): string {
  return text.replace(/[&|<>^]/g, '^$&');
}

function missingMessage(exe: string): string {
  return (
    `Orchtopus is not installed at ${exe}, so the PR block cannot run. ` +
    'If Orchtopus is updating, try again in a moment; otherwise reinstall it, ' +
    'or start this session without Orchtopus.'
  );
}

function checkPath(kind: string, path: string): string {
  if (path === '' || /["\r\n\0]/.test(path)) {
    throw new Error(`${kind} path cannot be written into the launcher`);
  }
  return path;
}

function isAscii(text: string): boolean {
  return /^[\x20-\x7e]*$/.test(text);
}

export function renderLauncher(input: LauncherInput): string {
  const exe = escapePercent(checkPath('executable', input.exePath));
  const helper = `%~dp0${escapePercent(checkPath('helper', basename(input.helperPath)))}`;
  const lines = [
    '@echo off',
    ...(isAscii(input.exePath) ? [] : ['chcp 65001 >nul']),
    'setlocal DisableDelayedExpansion',
    `if not exist "${exe}" goto missing`,
    `if not exist "${helper}" goto missing`,
    'set ELECTRON_RUN_AS_NODE=1',
    'set NODE_OPTIONS=',
    `"${exe}" "${helper}" %*`,
    'exit /b %ERRORLEVEL%',
    ':missing',
    ...BLOCKING_MODES.map((mode) => `if "%~1"=="${mode}" goto block`),
    'exit /b 0',
    ':block',
    `>&2 echo ${missingMessage(escapeEcho(exe))}`,
    'exit /b 2',
  ];
  return `${lines.join('\r\n')}\r\n`;
}
