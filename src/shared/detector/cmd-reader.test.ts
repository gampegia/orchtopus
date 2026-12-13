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
    ['cmd /c rd/s/q build', 'rd /s /q build'],
    ['cmd /c "rd /s/q build"', 'rd /s /q build'],
    ['cmd /c "rd,/s,/q,build"', 'rd /s /q build'],
    ['cmd /c "rd;/s;/q;build"', 'rd /s /q build'],
    ['cmd /c "rd.\\t3 /s /q"', 'rd .\\t3 /s /q'],
    ['cmd /c "^r^d /s x"', 'rd /s x'],
    ['cmd /c "@RD.EXE /s x"', 'rd .EXE /s x'],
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
    // The set's names become a `for` call, so the path checks see them.
    expect(summary(result)).toEqual(['for b*', 'rd /s /q %d']);
    expect(cmdCalls(result)[1]?.wild).toEqual([null, null, 'any']);
  });

  it('splits on parentheses and operators', async () => {
    const result = await read('cmd /c "(rd /s /q a) & (del /q b) && echo ok || echo no | more"');
    expect(summary(result)).toEqual(['rd /s /q a', 'del /q b', 'echo ok', 'echo no', 'more']);
    const more = cmdCalls(result)[4];
    expect(more?.fromPipe).toBe(cmdCalls(result)[3]);
  });

  it('I7: if a== b runs the command after b', async () => {
    expect(summary(await read('cmd /c "if a== b rd /s /q build"'))).toEqual(['rd /s /q build']);
    expect(summary(await read('cmd /c "if a ==b rd /s /q build"'))).toEqual(['rd /s /q build']);
    expect(summary(await read('cmd /c "if a==b rd /s /q build"'))).toEqual(['rd /s /q build']);
    expect(summary(await read('cmd /c "if a == b rd /s /q build"'))).toEqual(['rd /s /q build']);
  });

  it('I8: start skips a quoted title', async () => {
    const titled = await read('cmd /c \'start "t" git push --force\'');
    expect(titled.calls.find((c) => c.program === 'git')).toMatchObject({
      args: ['push', '--force'],
      wrappers: ['start'],
    });
    expect(summary(await read('cmd /c \'start "" rd /s x\'')).at(-1)).toBe('rd /s x');
  });

  it.each([
    'cmd /c \'start /b "t" git push --force\'',
    'cmd /c \'start /wait "" git push --force\'',
    'cmd /c \'start "" /b git push --force\'',
    'cmd /c \'start /d C:\\\\tmp "t" git push --force\'',
  ])('I8 and N2: %s skips the title after or before switches', async (text) => {
    const result = await read(text);
    expect(result.calls.find((c) => c.wrappers.includes('start'))).toMatchObject({
      program: 'git',
      args: ['push', '--force'],
    });
  });

  it.each([
    ["cmd //c cd build '&&' rd /s /q dist", 'rd /s /q dist'],
    ['cmd //c echo a\\&rd /s /q dist', 'rd /s /q dist'],
  ])(
    'R1: %s reads the command after an unquoted & passed as an argument',
    async (text, expected) => {
      expect(summary(await read(text))).toContain(expected);
    },
  );

  it('R2: call rd,/s,/q,build splits for the command call runs', async () => {
    const result = await read('cmd /c "call rd,/s,/q,build"');
    expect(result.calls.find((c) => c.wrappers.includes('call'))).toMatchObject({
      program: 'rd',
      args: ['/s', '/q', 'build'],
    });
    // An external program keeps its delimiters.
    expect(summary(await read('cmd /c "git push origin a,b"'))).toEqual(['git push origin a,b']);
    expect(summary(await read('cmd /c "if exist x rd,/s,/q,x"'))).toEqual(['rd /s /q x']);
  });

  it('I6: a for /f set that is a command is read, an unclear set is unknown-option', async () => {
    const backq = await read('cmd /c \'for /f "usebackq" %i in (`rd /s /q x`) do echo %i\'');
    expect(summary(backq)).toContain('rd /s /q x');
    const quoted = await read('cmd /c "for /f %i in (\'rd /s /q a)b\') do echo %i"');
    expect(summary(quoted)).toContain('rd /s /q a)b');
    const ps = await read(
      'cmd /c "for /f %i in (\'powershell -c \\"(Remove-Item -Recurse x)\\"\') do echo %i"',
    );
    expect(cmdCalls(ps).map((c) => c.program)).toContain('powershell');
    expect(codes(await read('cmd /c "for /f %i in (\'rd x) do echo %i"'))).toEqual([
      'unknown-option',
    ]);
    // A plain word list and a string set are data.
    expect(codes(await read('cmd /c "for %d in (a b) do echo %d"'))).toEqual([]);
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

  it('I1: redirects leave the words and go into redirects', async () => {
    const one = async (text: string) => {
      const call = cmdCalls(await read(text))[0];
      return { words: [call?.program, ...(call?.args ?? [])], redirects: call?.redirects };
    };
    expect(await one('cmd /c "echo x > .claude\\settings.json"')).toEqual({
      words: ['echo', 'x'],
      redirects: [{ op: '>', target: '.claude\\settings.json', wild: false }],
    });
    expect(await one('cmd /c "echo x>.claude/settings.json 2>nul"')).toEqual({
      words: ['echo', 'x'],
      redirects: [
        { op: '>', target: '.claude/settings.json', wild: false },
        { op: '2>', target: 'nul', wild: false },
      ],
    });
    expect(await one(`cmd /c 'rd /s /q dist 2>&1 1>>"a b.log" <in.txt'`)).toEqual({
      words: ['rd', '/s', '/q', 'dist'],
      redirects: [
        { op: '2>&1', target: '', wild: false },
        { op: '1>>', target: 'a b.log', wild: false },
        { op: '<', target: 'in.txt', wild: false },
      ],
    });
    expect(await one('cmd /c ">out.txt echo x"')).toEqual({
      words: ['echo', 'x'],
      redirects: [{ op: '>', target: 'out.txt', wild: false }],
    });
    expect(await one('cmd /c "echo x > %OUT%"')).toEqual({
      words: ['echo', 'x'],
      redirects: [{ op: '>', target: '%OUT%', wild: true }],
    });
  });

  it('I1: an escaped or quoted > stays in the word', async () => {
    expect(summary(await read('cmd /c "echo a^>b"'))).toEqual(['echo a>b']);
    const quoted = cmdCalls(await read('cmd /c \'echo "a > b"\''))[0];
    expect(quoted?.args).toEqual(['a > b']);
    expect(quoted?.redirects).toEqual([]);
  });
});
