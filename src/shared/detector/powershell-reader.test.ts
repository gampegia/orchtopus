import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { readCommand, type ReadResult } from './read';
import { createParserHost } from './parser-host';
import { powershellWasmPath, readerDeps } from './test-helpers/fixtures';
import type { NormalCall, ParserHost, PowerShellParser, ReaderDeps } from './types';

const CWD = 'C:\\work\\acme-app';
const deps = readerDeps();

function read(text: string, shell: 'bash' | 'pwsh' = 'pwsh', d: ReaderDeps = deps) {
  return readCommand({ text, shell, cwd: CWD, deps: d });
}

function call(result: ReadResult, program: string, index = 0): NormalCall {
  const found = result.calls.filter((c) => c.program === program)[index];
  if (found === undefined) {
    throw new Error(`no ${program}: ${result.calls.map((c) => c.program).join(', ')}`);
  }
  return found;
}

const codes = (result: ReadResult): string[] => result.unreadable.map((u) => u.code);
const programs = (result: ReadResult): string[] => result.calls.map((c) => c.program);

describe('powershell reader', () => {
  it('resolves the aliases ri, rm, del and iex', async () => {
    const result = await read(
      'ri -r -fo .\\dist; rm -Recurse node_modules; del x; iex "git status"',
    );
    expect(programs(result)).toEqual([
      'remove-item',
      'remove-item',
      'remove-item',
      'invoke-expression',
      'git',
    ]);
    expect(call(result, 'remove-item')).toMatchObject({
      shell: 'pwsh',
      args: ['-r', '-fo', '.\\dist'],
      wild: [null, null, null],
    });
    expect(call(result, 'git')).toMatchObject({ args: ['status'], depth: 1 });
    expect(result.unreadable).toEqual([]);
  });

  it("reads g`it and & 'git'", async () => {
    const result = await read("g`it reset --hard; & 'git' push --force");
    expect(programs(result)).toEqual(['git', 'git']);
    expect(call(result, 'git', 1).args).toEqual(['push', '--force']);
    expect(codes(await read('& $tool reset --hard'))).toEqual(['computed-program']);
  });

  it('reads quoted, merged and redirected arguments', async () => {
    const result = await read(
      'Remove-Item -Path "a b" -Recurse:$true *.log 2>&1 > out.txt | Out-Null',
    );
    const removeItem = call(result, 'remove-item');
    expect(removeItem.args).toEqual(['-Path', 'a b', '-Recurse:$true', '*.log']);
    expect(removeItem.globs).toEqual([false, false, false, true]);
    expect(removeItem.redirects).toEqual([
      { op: '2>&1', target: '', wild: false },
      { op: '>', target: 'out.txt', wild: false },
    ]);
    expect(call(result, 'out-null').fromPipe).toBe(removeItem);
  });

  it('decodes pwsh -Comm "..." and -EncodedCommand, a bad base64 is undecodable', async () => {
    const comm = await read('pwsh -NoProfile -Comm "git reset --hard"', 'bash');
    expect(call(comm, 'git')).toMatchObject({ shell: 'pwsh', args: ['reset', '--hard'] });

    const encoded = Buffer.from('git push --force', 'utf16le').toString('base64');
    const enc = await read(`powershell -EncodedCommand ${encoded}`);
    expect(call(enc, 'git').args).toEqual(['push', '--force']);
    expect(call(await read(`pwsh -ec ${encoded}`), 'git').args).toEqual(['push', '--force']);

    expect(codes(await read('pwsh -EncodedCommand !!notbase64!!'))).toEqual(['undecodable']);
    expect(codes(await read('pwsh -Bogus x'))).toEqual(['unknown-option']);
    expect(codes(await read('pwsh -c $cmd'))).toEqual(['computed-text']);
  });

  it('Remove-Item @p marks any', async () => {
    const result = await read('Remove-Item @p; Remove-Item $path');
    expect(call(result, 'remove-item').wild).toEqual(['any']);
    expect(call(result, 'remove-item', 1).wild).toEqual(['pos']);
  });

  it('--% stops parsing', async () => {
    const result = await read('git status --% /x %Y% "a"');
    expect(call(result, 'git')).toMatchObject({
      args: ['status', '/x', '%Y%', '"a"'],
      wild: [null, null, 'any', null],
    });
  });

  it('a parse error returns parse-error and the partial calls', async () => {
    const result = await read('git reset --hard; if (');
    expect(codes(result)).toContain('parse-error');
    expect(call(result, 'git').args).toEqual(['reset', '--hard']);
  });

  it('reads a literal string piped into iex', async () => {
    const result = await read("'git reset --hard' | iex");
    expect(call(result, 'git').args).toEqual(['reset', '--hard']);
    expect(codes(await read('$x | iex'))).toEqual(['computed-text']);
    expect(codes(await read('[scriptblock]::Create($s)'))).toEqual(['computed-text']);
  });

  it('I1: Start-Process reads value parameters and glued forms', async () => {
    const wd = await read("Start-Process -WorkingDirectory C:\\temp cmd '/c rd /s /q x'");
    const rd = wd.calls.find((c) => c.program === 'rd');
    expect(rd).toMatchObject({ args: ['/s', '/q', 'x'], cwd: { kind: 'known', path: 'C:\\temp' } });
    for (const text of [
      "Start-Process cmd -ArgumentList:'/c rd /s /q x'",
      "Start-Process -FilePath:cmd -ArgumentList '/c rd /s /q x'",
      "Start-Process -Wait -FilePath cmd -ArgumentList '/c rd /s /q x'",
    ]) {
      expect(call(await read(text), 'rd').args, text).toEqual(['/s', '/q', 'x']);
    }
    expect(
      call(await read('Start-Process git -ArgumentList "push","--force"'), 'git').args,
    ).toEqual(['push', '--force']);
    expect(codes(await read("Start-Process -Bogus x cmd '/c rd x'"))).toEqual(['unknown-option']);
  });

  it.each([
    ['cmd //c powershell -c "Get-Date; Remove-Item -Recurse build"', 'bash'],
    ["cmd /c powershell -c 'Get-Date; Remove-Item -Recurse build'", 'pwsh'],
    ['cmd /c "powershell -c ""Get-Date; Remove-Item -Recurse build"""', 'bash'],
  ] as const)('N1: %s reads the PowerShell statement after ;', async (text, shell) => {
    const removeItem = call(await read(text, shell), 'remove-item');
    expect(removeItem).toMatchObject({ args: ['-Recurse', 'build'], depth: 2 });
  });

  it("R1: cmd /c cd build '&&' rd /s /q dist from PowerShell reads rd", async () => {
    const result = await read("cmd /c cd build '&&' rd /s /q dist");
    expect(call(result, 'rd')).toMatchObject({ shell: 'cmd', args: ['/s', '/q', 'dist'] });
  });

  it('R2: an external program after if keeps ; in its tail', async () => {
    const text = 'cmd /c "if exist x powershell -c Get-Date;Remove-Item -Recurse build"';
    expect(call(await read(text, 'bash'), 'remove-item').args).toEqual(['-Recurse', 'build']);
  });

  it('I9: InvokeScript and NewScriptBlock are computed-text', async () => {
    const text = "$ExecutionContext.InvokeCommand.InvokeScript('Remove-Item -Recurse -Force x')";
    expect(codes(await read(text))).toEqual(['computed-text']);
    expect(codes(await read("$ExecutionContext.InvokeCommand.NewScriptBlock('x')"))).toEqual([
      'computed-text',
    ]);
  });

  it('I11: deep nesting reads in linear time', async () => {
    const text = '('.repeat(4000) + 'Remove-Item -Recurse x' + ')'.repeat(4000);
    const started = Date.now();
    const result = await read(text);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(call(result, 'remove-item').args).toEqual(['-Recurse', 'x']);
  });

  it('the PowerShell tool loads the parser, Bash text does not', async () => {
    let loads = 0;
    const real = deps.parsers;
    const counting: ParserHost = {
      loadPowerShell: (): Promise<PowerShellParser> => {
        loads++;
        return real.loadPowerShell();
      },
    };
    const d = { ...deps, parsers: counting };
    await read('git status', 'bash', d);
    expect(loads).toBe(0);
    await read('pwsh -c "x"', 'bash', d);
    expect(loads).toBe(1);
  });

  it('the parser host loads once and caches the parser; a failed load is retried', async () => {
    const host = createParserHost({ powershellWasm: powershellWasmPath() });
    const first = await host.loadPowerShell();
    expect(await host.loadPowerShell()).toBe(first);

    const broken = createParserHost({ powershellWasm: `${powershellWasmPath()}.missing` });
    const a = broken.loadPowerShell();
    await expect(a).rejects.toThrow();
    const b = broken.loadPowerShell();
    expect(b).not.toBe(a);
    await expect(b).rejects.toThrow();
  });

  it('no-parser when the host cannot load', async () => {
    const broken: ParserHost = { loadPowerShell: () => Promise.reject(new Error('missing')) };
    const result = await read('git status', 'pwsh', { ...deps, parsers: broken });
    expect(codes(result)).toEqual(['no-parser']);
    expect(result.calls).toEqual([]);
  });

  it('I2: an expression statement with a redirect is a write-output call with the redirects', async () => {
    const result = await read("'{}' >> .claude\\settings.local.json; $s > b.json 2>&1; 1 + 1");
    expect(programs(result)).toEqual(['write-output', 'write-output']);
    expect(call(result, 'write-output').redirects).toEqual([
      { op: '>>', target: '.claude\\settings.local.json', wild: false },
    ]);
    expect(call(result, 'write-output', 1)).toMatchObject({
      args: [],
      redirects: [
        { op: '>', target: 'b.json', wild: false },
        { op: '2>&1', target: '', wild: false },
      ],
    });
  });

  it('I2: a command with a redirect keeps it on the command, no extra call', async () => {
    const result = await read('Get-Date > out.txt; "x" | Out-File a');
    expect(programs(result)).toEqual(['get-date', 'out-file']);
  });

  it('round 1: typographic quotes and dashes read like ASCII ones', async () => {
    const result = await read('git reset \u201c--hard\u201d; Remove-Item \u2013Recurse x');
    expect(call(result, 'git').args).toEqual(['reset', '--hard']);
    expect(call(result, 'remove-item').args).toEqual(['-Recurse', 'x']);
  });

  it('round 1: @() of literals is their list; with a variable it is computed', async () => {
    const result = await read("Start-Process git -ArgumentList @('reset', '--hard'); rm @($x)");
    // Round 3: each item of a literal list is a word of its own.
    expect(call(result, 'start-process').args).toEqual(['git', '-ArgumentList', 'reset', '--hard']);
    expect(call(result, 'git').args).toEqual(['reset', '--hard']);
    expect(call(result, 'remove-item').wild).toEqual(['pos']);
  });

  it('round 1: a here-string is its text; iex reads it', async () => {
    const piped = await read("@'\ngit reset --hard\n'@ | iex");
    expect(call(piped, 'git').args).toEqual(['reset', '--hard']);
    const arg = await read('iex @"\ngit clean -fdx\n"@');
    expect(call(arg, 'git').args).toEqual(['clean', '-fdx']);
  });

  it('round 1: (Join-Path a b) is a\\b and stays computed', async () => {
    const result = await read("Get-Content (Join-Path -Path $HOME -ChildPath '.ssh\\id_rsa')");
    expect(call(result, 'get-content')).toMatchObject({
      args: ['$HOME\\.ssh\\id_rsa'],
      wild: ['pos'],
    });
  });

  it('round 1: PowerShell 7 forms parse; a rewrite never hides a command', async () => {
    for (const text of [
      'Get-ChildItem | Where-Object { $_.Length -gt 1MB }',
      "$x = $null ?? 'a'",
      "$y = $ok ? 'a' : 'b'",
      "switch ($v) { 'a' { npm ci } default { npm install } }",
    ]) {
      expect(codes(await read(text)), text).toEqual([]);
    }
    const hidden = await read('$x = $null ?? (Remove-Item -Recurse dist)');
    expect(codes(hidden)).toEqual([]);
    expect(call(hidden, 'remove-item').args).toEqual(['-Recurse', 'dist']);
    // Text that does not parse after the rewrite is still a parse error.
    expect(codes(await read('$x = $a ?? (Remove-Item'))).toContain('parse-error');
  });

  it('round 1: a job script block runs in a folder of its own', async () => {
    const result = await read(
      'Start-Job -WorkingDirectory C:\\x { Remove-Item -Recurse dist }; ls',
    );
    expect(call(result, 'remove-item').cwd.kind).toBe('unknown');
    expect(call(result, 'ls').cwd).toEqual({ kind: 'known', path: CWD });
  });

  it('round 1: [IO.File] calls are calls with their string arguments', async () => {
    const result = await read('[IO.File]::WriteAllText("$HOME\\.claude\\a.json", \'{}\')');
    expect(call(result, '[io.file]::writealltext')).toMatchObject({
      args: ['$HOME\\.claude\\a.json', '{}'],
      wild: ['pos', null],
    });
  });

  it('round 1: pwsh -wd moves the cwd of its text; -File - reads stdin', async () => {
    const wd = await read('pwsh -NoProfile -wd C:\\other -c "Remove-Item -Recurse dist"');
    expect(call(wd, 'remove-item').cwd).toEqual({ kind: 'known', path: 'C:\\other' });
    const stdin = await read("'git reset --hard' | pwsh -NoProfile -File -");
    expect(call(stdin, 'git').args).toEqual(['reset', '--hard']);
  });
});
