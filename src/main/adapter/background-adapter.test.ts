// The background adapter against the fake claude CLI (temp config dir, trusted temp folders).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listAgents } from '../claude/agents';
import { AdapterError, StartError, type StartInput } from './agent-adapter';
import {
  buildStartArgs,
  COMMAND_LINE_MAX,
  commandLineLength,
  createBackgroundAdapter,
} from './background-adapter';
import { setupFakeClaude, sleep, waitFor, type FakeClaude } from './testing';

let fake: FakeClaude;

beforeEach(() => {
  fake = setupFakeClaude();
});

afterEach(async () => {
  await fake.cleanup();
});

function input(cwd: string, change: Partial<StartInput> = {}): StartInput {
  return {
    cwd,
    settingsFile: `${fake.root}\\settings.json`,
    systemPromptFile: `${fake.root}\\workflow.md`,
    name: 'upload-fix',
    mode: 'auto',
    model: null,
    effort: null,
    prompt: null,
    agentsJson: null,
    pluginDirs: [],
    ...change,
  };
}

function adapter() {
  return createBackgroundAdapter({ cmd: fake.cmd, now: Date.now, sleep });
}

/** The argv of every `--bg` call recorded so far. */
function bgCalls(): string[][] {
  return fake.argv().filter((argv) => argv.includes('--bg'));
}

describe('background adapter', { timeout: 30_000 }, () => {
  it('passes the flags in order and omits unset model, effort and prompt', async () => {
    const a = adapter();
    const dir = fake.folder('acme-app');
    await a.start(input(dir));
    expect(bgCalls()).toHaveLength(1);
    expect(bgCalls()[0]).toEqual([
      '--bg',
      '--settings',
      `${fake.root}\\settings.json`,
      '--append-system-prompt-file',
      `${fake.root}\\workflow.md`,
      '--permission-mode',
      'auto',
      '--name',
      'upload-fix',
    ]);

    await a.start(
      input(fake.folder('acme-web'), {
        mode: 'manual',
        model: 'haiku',
        effort: 'low',
        prompt: 'Fix the upload.',
        name: 'report-export',
      }),
    );
    expect(bgCalls()[1]).toEqual([
      '--bg',
      '--settings',
      join(fake.root, 'settings.json'),
      '--append-system-prompt-file',
      join(fake.root, 'workflow.md'),
      '--model',
      'haiku',
      '--effort',
      'low',
      '--permission-mode',
      'manual',
      '--name',
      'report-export',
      'Fix the upload.',
    ]);
  });

  it('puts --agents and --plugin-dir between the system prompt file and the model', () => {
    expect(
      buildStartArgs({
        cwd: 'C:\\acme-app',
        settingsFile: 's.json',
        systemPromptFile: 'p.md',
        name: 'i18n-de',
        mode: 'auto',
        model: 'opus',
        effort: 'high',
        prompt: '--not-a-flag',
        agentsJson: '{"reviewer":{}}',
        pluginDirs: ['C:\\plugins\\a', 'C:\\plugins\\b'],
      }),
    ).toEqual([
      '--bg',
      '--settings',
      's.json',
      '--append-system-prompt-file',
      'p.md',
      '--agents',
      '{"reviewer":{}}',
      '--plugin-dir',
      'C:\\plugins\\a',
      '--plugin-dir',
      'C:\\plugins\\b',
      '--model',
      'opus',
      '--effort',
      'high',
      '--permission-mode',
      'auto',
      '--name',
      'i18n-de',
      ' --not-a-flag',
    ]);
  });

  it('never passes --session-id or bypassPermissions', async () => {
    const a = adapter();
    await a.start(input(fake.folder('acme-app'), { mode: 'manual', prompt: 'hello' }));
    await a.start(input(fake.folder('acme-web'), { mode: 'auto' }));
    for (const argv of fake.argv()) {
      expect(argv).not.toContain('--session-id');
      expect(argv.join(' ')).not.toContain('bypassPermissions');
      expect(argv).not.toContain('--bare');
    }
    expect(() =>
      buildStartArgs({
        ...input('C:\\acme-app'),
        mode: 'bypassPermissions' as unknown as 'auto',
      }),
    ).toThrow(StartError);
  });

  it('reads the session id from agents --json', async () => {
    const a = adapter();
    const dir = fake.folder('acme-app');
    const started = await a.start(input(dir, { prompt: 'hello' }));
    const entries = await listAgents(fake.cmd);
    expect(entries).toHaveLength(1);
    expect(started).toEqual({ sessionId: entries[0]?.sessionId, shortId: entries[0]?.id });
    expect(started.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    // The scenario moves on between the two calls, so compare who is listed, not the state.
    expect((await a.list()).map((e) => e.sessionId)).toEqual([started.sessionId]);
  });

  it('throws StartError when the folder is not trusted', async () => {
    const a = adapter();
    const dir = fake.folder('acme-app', false);
    const error = await a.start(input(dir)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StartError);
    expect((error as Error).message).toContain('Workspace not trusted');
  });

  it('throws StartError when no session shows up in agents --json', async () => {
    let clock = 0;
    const a = createBackgroundAdapter({
      cmd: fake.cmd,
      // Every entry looks older than the start, so none matches.
      now: () => (clock += 3_600_000) + Date.now(),
      sleep: () => Promise.resolve(),
    });
    const error = await a.start(input(fake.folder('acme-app'))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StartError);
    expect((error as Error).message).toBe('session id not found');
  });

  it('never adopts another session in the folder when a different short id was printed', async () => {
    const dir = fake.folder('acme-app');
    // `--bg` really starts a session (like a user's own one), but prints another short id.
    const wrapper = join(fake.root, 'other-id.mjs');
    writeFileSync(
      wrapper,
      [
        "import { spawnSync } from 'node:child_process';",
        'const args = process.argv.slice(2);',
        "if (args.includes('--bg')) {",
        `  spawnSync(process.execPath, [${JSON.stringify(fake.cmd.prefixArgs[0])}, ...args], { stdio: 'ignore', windowsHide: true });`,
        "  process.stdout.write('backgrounded · 0badc0de · upload-fix\\n');",
        '} else {',
        `  await import(${JSON.stringify(pathToFileURL(fake.cmd.prefixArgs[0] ?? '').href)});`,
        '}',
      ].join('\n'),
    );
    let offset = 0;
    const a = createBackgroundAdapter({
      cmd: { command: fake.cmd.command, prefixArgs: [wrapper] },
      now: () => Date.now() + offset,
      sleep: () => {
        offset += 5_000;
        return Promise.resolve();
      },
    });
    const error = await a.start(input(dir)).catch((e: unknown) => e);
    expect((await listAgents(fake.cmd)).map((e) => e.id)).not.toContain('0badc0de');
    expect(await listAgents(fake.cmd)).toHaveLength(1);
    expect(error).toBeInstanceOf(StartError);
    expect((error as Error).message).toBe('session id not found');
  });

  it('resume and attach refuse a session whose folder is unknown', async () => {
    const a = adapter();
    const ref = { sessionId: '00000000-0000-4000-8000-000000000000', shortId: '00000000' };
    await expect(a.resume(ref)).rejects.toThrow(AdapterError);
    await expect(a.resume(ref)).rejects.toThrow('Session folder unknown.');
    await expect(a.attach(ref, { cols: 80, rows: 24 })).rejects.toThrow('Session folder unknown.');
    expect(fake.argv().filter((argv) => argv.includes('--resume'))).toEqual([]);
  });

  it('resume passes no flag besides --bg --resume', async () => {
    const a = adapter();
    const dir = fake.folder('acme-app');
    const started = await a.start(input(dir, { model: 'haiku', prompt: 'hello' }));
    await a.stop(started);
    await waitFor(async () => (await a.list())[0]?.state === 'done');

    await a.resume(started);
    const resumes = fake.argv().filter((argv) => argv.includes('--resume'));
    expect(resumes).toEqual([['--bg', '--resume', started.sessionId]]);
    const [entry] = await a.list();
    expect(entry?.sessionId).toBe(started.sessionId);
    expect(entry?.status).not.toBeNull();
  });

  it('start and resume refuse session flags that are odd in count, unknown or a flag as value', async () => {
    const bad = [
      ['--plugin-dir'],
      ['--settings', 'C:\\other\\settings.json'],
      ['--debug-file', '--dangerously-skip-permissions'],
    ];
    const a = adapter();
    const dir = fake.folder('acme-app');
    const ref = { sessionId: '00000000-0000-4000-8000-000000000000', shortId: '00000000' };
    for (const launchFlags of bad) {
      expect(() => buildStartArgs(input(dir, { launchFlags }))).toThrow(StartError);
      await expect(a.start(input(dir, { launchFlags }))).rejects.toThrow(StartError);
      await expect(a.resume(ref, launchFlags)).rejects.toThrow(AdapterError);
    }
    expect(() => buildStartArgs(input(dir, { launchFlags: ['--plugin-dir'] }))).toThrow(
      'Invalid session flags.',
    );
    expect(() => buildStartArgs(input(dir, { launchFlags: ['--settings', 'x'] }))).toThrow(
      'Invalid session flags.',
    );
    expect(() => buildStartArgs(input(dir, { launchFlags: ['--debug-file', '-x'] }))).toThrow(
      'Invalid session flag value.',
    );
    await expect(a.resume(ref, ['--settings', 'x'])).rejects.toThrow('Invalid session flags.');
    expect(bgCalls()).toEqual([]);
  });

  it('stop uses the short id', async () => {
    const a = adapter();
    const started = await a.start(input(fake.folder('acme-app'), { prompt: 'hello' }));
    await a.stop(started);
    expect(fake.argv().filter((argv) => argv[0] === 'stop')).toEqual([['stop', started.shortId]]);
    const [entry] = await a.list();
    expect(entry?.state).toBe('done');
    expect(entry?.status).toBeNull();
  });
});

describe('commandLineLength', () => {
  it('counts plain arguments unquoted, joined by single spaces', () => {
    // C:\x\claude.exe --bg
    expect(commandLineLength(String.raw`C:\x\claude.exe`, ['--bg'])).toBe(15 + 1 + 4);
  });

  it('quotes an argument with a space', () => {
    // c "a b"
    expect(commandLineLength('c', ['a b'])).toBe(1 + 1 + 5);
  });

  it('escapes an embedded quote', () => {
    // c "say \"hi\""
    expect(commandLineLength('c', ['say "hi"'])).toBe(1 + 1 + 12);
  });

  it('doubles a trailing backslash before the closing quote', () => {
    // c "a b\\"
    expect(commandLineLength('c', ['a b\\'])).toBe(1 + 1 + 1 + 6);
  });

  it('doubles backslashes before an embedded quote', () => {
    // c "a\\\"b"
    expect(commandLineLength('c', [String.raw`a\"b`])).toBe(1 + 1 + 8);
  });

  it('quotes an empty argument and leaves a path without spaces alone', () => {
    // c "" C:\a\b
    expect(commandLineLength('c', ['', String.raw`C:\a\b`])).toBe(1 + 1 + 2 + 1 + 6);
  });

  it('quotes the executable when its path has a space', () => {
    // "C:\Program Files\c.exe"
    expect(commandLineLength(String.raw`C:\Program Files\c.exe`, [])).toBe(22 + 2);
  });
});

describe('background adapter command line cap', { timeout: 30_000 }, () => {
  // A prompt with a space is quoted, so its length is exact: one unit per added letter.
  const lineLength = (dir: string, letters: number): number =>
    commandLineLength(fake.cmd.command, [
      ...fake.cmd.prefixArgs,
      ...buildStartArgs(input(dir, { prompt: `a "b" ${'c'.repeat(letters)}` })),
    ]);
  const promptFor = (dir: string, target: number): string =>
    `a "b" ${'c'.repeat(target - lineLength(dir, 0))}`;

  it('spawns when the command line is exactly at the cap', async () => {
    expect(COMMAND_LINE_MAX).toBe(32_000);
    const dir = fake.folder('acme-app');
    const prompt = promptFor(dir, COMMAND_LINE_MAX);
    expect(lineLength(dir, prompt.length - 'a "b" '.length)).toBe(COMMAND_LINE_MAX);
    await adapter().start(input(dir, { prompt }));
    expect(bgCalls()).toHaveLength(1);
  });

  it('refuses one unit over the cap without spawning', async () => {
    const dir = fake.folder('acme-app');
    const prompt = promptFor(dir, COMMAND_LINE_MAX + 1);
    expect(lineLength(dir, prompt.length - 'a "b" '.length)).toBe(COMMAND_LINE_MAX + 1);
    await expect(adapter().start(input(dir, { prompt }))).rejects.toThrow(
      'The start command is too long for Windows. Shorten the first prompt, or paste it after the session starts.',
    );
    expect(fake.argv()).toHaveLength(0);
  });

  it('passes a single-word prompt with a leading space so it is not read as a subcommand', () => {
    const args = buildStartArgs(input('C:\\acme-app', { prompt: 'update' }));
    expect(args.at(-1)).toBe(' update');
    expect(buildStartArgs(input('C:\\acme-app', { prompt: 'fix the upload' })).at(-1)).toBe(
      'fix the upload',
    );
  });
});
