import { describe, expect, it } from 'vitest';
import { DEFAULT_READER_SETTINGS, readCommand, type ReadResult } from './read';
import { readerDeps } from './test-helpers/fixtures';
import type { ParserHost, PowerShellParser, ReaderDeps } from './types';

const CWD = 'C:\\work\\acme-app';

function read(
  text: string,
  shell: 'bash' | 'pwsh' = 'bash',
  overrides: Partial<ReaderDeps> = {},
): Promise<ReadResult> {
  return readCommand({ text, shell, cwd: CWD, deps: readerDeps(overrides) });
}

const codes = (result: ReadResult): string[] => result.unreadable.map((u) => u.code);

/** `git status` inside `levels` command substitutions. */
function nested(levels: number): string {
  return 'echo $('.repeat(levels) + 'git status' + ')'.repeat(levels);
}

describe('readCommand', () => {
  it('has the default settings', () => {
    expect(DEFAULT_READER_SETTINGS).toEqual({ maxDepth: 6, maxTextLength: 10_000 });
  });

  it('depth 6 reads, depth 7 is too-deep', async () => {
    const six = await read(nested(6));
    expect(codes(six)).toEqual([]);
    expect(six.calls.find((c) => c.program === 'git')?.depth).toBe(6);

    const seven = await read(nested(7));
    expect(codes(seven)).toEqual(['too-deep']);
    expect(seven.calls.some((c) => c.program === 'git')).toBe(false);

    // Nested shell text counts the same way.
    const shells = await read('bash -c "bash -c \\"git status\\""', 'bash', {
      settings: { maxDepth: 1, maxTextLength: 10_000 },
    });
    expect(codes(shells)).toEqual(['too-deep']);
  });

  it('10,000 characters read, 10,001 is too-long', async () => {
    const base = 'git status ';
    const ok = base + 'a'.repeat(10_000 - base.length);
    expect(ok.length).toBe(10_000);
    const okResult = await read(ok);
    expect(codes(okResult)).toEqual([]);
    expect(okResult.calls).toHaveLength(1);

    const tooLong = await read(ok + 'a');
    expect(codes(tooLong)).toEqual(['too-long']);
    expect(tooLong.calls).toEqual([]);
  });

  it('both limits come from settings', async () => {
    const settings = { maxDepth: 2, maxTextLength: 20 };
    expect(
      codes(await read(nested(2), 'bash', { settings: { ...settings, maxTextLength: 99 } })),
    ).toEqual([]);
    expect(
      codes(await read(nested(3), 'bash', { settings: { ...settings, maxTextLength: 99 } })),
    ).toEqual(['too-deep']);
    expect(codes(await read('git status --short --branch', 'bash', { settings }))).toEqual([
      'too-long',
    ]);
  });

  it('Review Focus 4: a bidi or zero-width character in a program or option word is hidden-characters (unquoted), inside quotes it is not', async () => {
    const program = await read('rm\u200B -rf build');
    expect(codes(program)).toContain('hidden-characters');
    expect(program.hidden).toEqual([{ index: 2, codePoint: 0x200b, quoted: false }]);

    const option = await read('git push -\u202Ef origin', 'pwsh');
    expect(codes(option)).toContain('hidden-characters');

    const quoted = await read('git commit -m "fix \u202E text"');
    expect(codes(quoted)).toEqual([]);
    expect(quoted.hidden).toEqual([{ index: 19, codePoint: 0x202e, quoted: true }]);

    // Quoted for the outer shell, unquoted for the nested one.
    const inner = await read('bash -c "rm\u200B -rf build"');
    expect(codes(inner)).toContain('hidden-characters');
  });

  it('M4: GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM and GIT_CONFIG are git-config-env', async () => {
    expect(codes(await read('GIT_CONFIG_GLOBAL=/c/x/cfg git x'))).toEqual(['git-config-env']);
    expect(codes(await read('GIT_CONFIG_SYSTEM=/c/x/cfg git x'))).toEqual(['git-config-env']);
    expect(codes(await read("$env:GIT_CONFIG='x'; git x", 'pwsh'))).toEqual(['git-config-env']);
    expect(codes(await read('GIT_CONFIG_NOSYSTEM=1 git status'))).toEqual([]);
  });

  it('a reason names its code, plain detail and the text it is about', async () => {
    const result = await read('eval "$X"; git status');
    expect(result.unreadable).toEqual([
      { code: 'computed-text', detail: 'runs text that is built at run time', text: 'eval "$X"' },
    ]);
  });

  it('I10: a reader that throws gives parse-error and keeps the calls read so far', async () => {
    const throwing = {
      parse: () => {
        throw new Error('boom');
      },
    } as unknown as PowerShellParser;
    const parsers: ParserHost = { loadPowerShell: () => Promise.resolve(throwing) };
    const result = await read('git status; pwsh -c "x"', 'bash', { parsers });
    expect(result.calls.map((c) => c.program)).toEqual(['git', 'pwsh']);
    expect(result.unreadable).toEqual([
      { code: 'parse-error', detail: 'the reader failed: boom', text: 'x' },
    ]);
  });

  it('a syntax error keeps the calls before it', async () => {
    for (const shell of ['bash', 'pwsh'] as const) {
      const result = await read('git reset --hard; if (', shell);
      expect(codes(result)).toContain('parse-error');
      const git = result.calls.find((c) => c.program === 'git');
      expect(git?.args).toEqual(['reset', '--hard']);
    }
  });
});
