import { describe, expect, it } from 'vitest';
import { DEFAULT_READER_SETTINGS, readCommand, type ReadResult } from './read';
import type { NormalCall, ReaderDeps } from './types';

const CWD = 'C:\\work\\acme-app';

const deps: ReaderDeps = {
  parsers: { loadPowerShell: () => Promise.reject(new Error('no parser in this test')) },
  settings: DEFAULT_READER_SETTINGS,
  home: 'C:\\Users\\demo',
  shellInitAllow: [],
};

/** cmd.exe text is reached only through nesting, so every case starts in Bash. */
function read(text: string): Promise<ReadResult> {
  return readCommand({ text, shell: 'bash', cwd: CWD, deps });
}

function cmdCalls(result: ReadResult): NormalCall[] {
  return result.calls.filter((c) => c.shell === 'cmd');
}

const codes = (result: ReadResult): string[] => result.unreadable.map((u) => u.code);
const summary = (result: ReadResult): string[] =>
  cmdCalls(result).map((c) => [c.program, ...c.args].join(' '));

describe('cmd reader', () => {
  it.each([
    ['cmd /c "rd /s /q build"', 'rd /s /q build'],
    ['cmd //c "rd /s /q build"', 'rd /s /q build'],
    ['cmd /s/c "rd /s /q build"', 'rd /s /q build'],
    ['cmd /d /q /c "rd /s /q build"', 'rd /s /q build'],
    ['cmd /crd /s x', 'rd /s x'],
    ['cmd.exe /c rmdir /S /Q dist', 'rmdir /S /Q dist'],
    ['cmd /c rd/s/q build', 'rd /s/q build'],
    ['cmd /c "^r^d /s x"', 'rd /s x'],
    ['cmd /c "@RD.EXE /s x"', 'rd /s x'],
  ])('%s reads %s', async (text, expected) => {
    const result = await read(text);
    expect(result.unreadable).toEqual([]);
    expect(summary(result)).toEqual([expected]);
    expect(cmdCalls(result)[0]?.depth).toBe(1);
  });

  it('reads if exist x (rd /s /q x)', async () => {
    const result = await read('cmd /c "if exist x (rd /s /q x) else (del /q y)"');
    expect(summary(result)).toEqual(['rd /s /q x', 'del /q y']);
    expect(codes(result)).toEqual([]);
  });

  it('reads for /d %d in (b*) do rd /s /q %d', async () => {
    const result = await read('cmd /c "for /d %d in (b*) do rd /s /q %d"');
    expect(summary(result)).toEqual(['rd /s /q %d']);
    expect(cmdCalls(result)[0]?.wild).toEqual([null, null, 'any']);
  });

  it('splits on parentheses and operators', async () => {
    const result = await read('cmd /c "(rd /s /q a) & (del /q b) && echo ok || echo no | more"');
    expect(summary(result)).toEqual(['rd /s /q a', 'del /q b', 'echo ok', 'echo no', 'more']);
    const more = cmdCalls(result)[4];
    expect(more?.fromPipe).toBe(cmdCalls(result)[3]);
  });

  it('%X% is a computed word', async () => {
    const result = await read('cmd /c "rd /s /q %TARGET%"');
    expect(cmdCalls(result)[0]?.wild).toEqual([null, null, 'any']);
    expect(codes(await read('cmd /c "%TOOL% /s x"'))).toEqual(['computed-program']);
    expect(codes(await read('cmd /c %CMD%'))).toEqual(['computed-program']);
  });

  it('cmd /x ... and a condition the splitter does not know are unknown-option', async () => {
    expect(codes(await read('cmd /x /c "rd /s x"'))).toEqual(['unknown-option']);
    expect(codes(await read('cmd /c "if foo bar rd /s x"'))).toEqual(['unknown-option']);
  });
});
