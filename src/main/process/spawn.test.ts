import type { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitEnv } from '../child-env';
import {
  createSpawner,
  ENFORCE_GIT_POSTURE,
  GIT_REQUIRED_ARGS,
  GITHOOK_EVENTS,
  spawnFile,
  type SpawnRequest,
} from './spawn';

type Done = (error: Error | null, stdout: string, stderr: string) => void;

interface Call {
  file: string;
  args: readonly string[];
  options: Record<string, unknown>;
  done: Done;
  child: FakeChild;
}

interface FakeChild {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn<() => boolean>>;
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn<(text?: string) => void>> };
}

const ROOT = 'C:\\Users\\demo\\acme-app';
const GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';
const WHERE = 'C:\\Windows\\System32\\where.exe';
const BASE = { PATH: 'C:\\bin', SystemRoot: 'D:\\Win' };

afterEach(() => {
  vi.unstubAllEnvs();
});

/** An execFile that records every call and lets the test finish it. */
function fakeExec(onCall?: (call: Call, index: number) => void) {
  const calls: Call[] = [];
  const exec = ((
    file: string,
    args: readonly string[],
    options: Record<string, unknown>,
    done: Done,
  ) => {
    const child: FakeChild = {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
      stdin: Object.assign(new EventEmitter(), { end: vi.fn<(text?: string) => void>() }),
    };
    const call: Call = { file, args, options, done, child };
    calls.push(call);
    onCall?.(call, calls.length - 1);
    return child;
  }) as unknown as typeof execFile;
  return { calls, exec };
}

function gitRequest(extra: Partial<SpawnRequest> = {}): SpawnRequest {
  return { file: GIT, args: ['status'], cwd: ROOT, timeoutMs: 1000, ...extra };
}

function killedError(): Error {
  return Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' as const });
}

describe('spawnFile', () => {
  it('uses the env builder of the table entry, never process.env', async () => {
    vi.stubEnv('GIT_DIR', 'C:/elsewhere/.git');
    vi.stubEnv('CLAUDECODE', '1');
    const fake = fakeExec((call) => {
      call.done(null, '', '');
    });
    const spawn = createSpawner({ execFile: fake.exec, platform: 'win32' });
    await spawn('git', gitRequest());
    await spawn('claude', { file: GIT, args: ['--version'], cwd: ROOT, timeoutMs: 1000 });
    await spawn('where-code', { file: WHERE, args: ['code'], cwd: ROOT, timeoutMs: 1000 });
    const [git, claude, where] = fake.calls.map((c) => c.options['env'] as Record<string, string>);
    expect(git).not.toHaveProperty('GIT_DIR');
    expect(git).toMatchObject({ GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
    expect(claude).not.toHaveProperty('CLAUDECODE');
    expect(where).not.toHaveProperty('CLAUDECODE');
    expect(where).not.toHaveProperty('LC_ALL');
  });

  it('git and where-code keep NoDefaultCurrentDirectoryInExePath, claude drops it', async () => {
    const base = { ...BASE, NoDefaultCurrentDirectoryInExePath: '1' };
    const fake = fakeExec((call) => {
      call.done(null, '', '');
    });
    const spawn = createSpawner({ execFile: fake.exec, baseEnv: base, platform: 'win32' });
    await spawn('git', gitRequest());
    await spawn('where-code', { file: WHERE, args: ['code'], cwd: ROOT, timeoutMs: 1000 });
    await spawn('claude', { file: GIT, args: ['--version'], cwd: ROOT, timeoutMs: 1000 });
    const [git, where, claude] = fake.calls.map((c) => c.options['env'] as Record<string, string>);
    expect(git?.['NoDefaultCurrentDirectoryInExePath']).toBe('1');
    expect(where?.['NoDefaultCurrentDirectoryInExePath']).toBe('1');
    expect(claude).not.toHaveProperty('NoDefaultCurrentDirectoryInExePath');
  });

  it('forces windowsHide and no shell', async () => {
    const fake = fakeExec((call) => {
      call.done(null, '', '');
    });
    const spawn = createSpawner({ execFile: fake.exec, platform: 'win32' });
    await spawn('git', gitRequest());
    expect(fake.calls[0]?.options).toMatchObject({
      windowsHide: true,
      shell: false,
      cwd: ROOT,
      encoding: 'utf8',
    });
    // The timeout is ours (it ends the whole tree), never execFile's.
    expect(fake.calls[0]?.options['timeout']).toBeUndefined();
  });

  it('refuses a cwd that is not a drive path', async () => {
    const fake = fakeExec();
    const spawn = createSpawner({ execFile: fake.exec, platform: 'win32' });
    await expect(spawn('git', gitRequest({ cwd: '\\\\host\\share' }))).rejects.toThrow(
      /drive path/,
    );
    await expect(spawn('git', gitRequest({ cwd: 'relative\\dir' }))).rejects.toThrow(/drive path/);
    expect(fake.calls).toEqual([]);
  });

  it('icacls, whoami and reg run only from System32 of the checked system root', async () => {
    const fake = fakeExec((call) => {
      call.done(null, '', '');
    });
    const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
    for (const id of ['icacls', 'whoami', 'reg'] as const) {
      const exe = `${id}.exe`;
      await expect(
        spawn(id, {
          file: `D:\\Win\\System32\\${exe}`,
          args: [],
          cwd: 'D:\\Win\\System32',
          timeoutMs: 1000,
        }),
      ).resolves.toMatchObject({ kind: 'exit' });
      for (const file of [
        `C:\\Tools\\${exe}`,
        `D:\\Win\\System32\\other.exe`,
        `D:\\Win\\SysWOW64\\${exe}`,
      ]) {
        await expect(
          spawn(id, { file, args: [], cwd: 'D:\\Win\\System32', timeoutMs: 1000 }),
        ).rejects.toThrow(`spawnFile: the file of "${id}" must be D:\\Win\\System32\\${exe}.`);
      }
    }
    expect(fake.calls).toHaveLength(3);
  });

  it('refuses a relative or UNC file for non-claude ids', async () => {
    const fake = fakeExec();
    const spawn = createSpawner({ execFile: fake.exec, platform: 'win32' });
    await expect(spawn('git', gitRequest({ file: 'git' }))).rejects.toThrow(/absolute/);
    await expect(spawn('git', gitRequest({ file: '\\\\host\\share\\git.exe' }))).rejects.toThrow(
      /absolute/,
    );
    await expect(spawn('where-code', gitRequest({ file: 'where' }))).rejects.toThrow(/absolute/);
    for (const id of ['icacls', 'whoami', 'reg'] as const) {
      await expect(
        spawn(id, { file: `${id}.exe`, args: [], cwd: ROOT, timeoutMs: 1000 }),
      ).rejects.toThrow(/absolute/);
      await expect(
        spawn(id, { file: `\\\\host\\share\\${id}.exe`, args: [], cwd: ROOT, timeoutMs: 1000 }),
      ).rejects.toThrow(/absolute/);
    }
    expect(fake.calls).toEqual([]);
  });

  it('refuses extraEnv for claude', async () => {
    const fake = fakeExec();
    const spawn = createSpawner({ execFile: fake.exec, platform: 'win32' });
    await expect(
      spawn('claude', {
        file: GIT,
        args: ['--version'],
        cwd: ROOT,
        timeoutMs: 1000,
        extraEnv: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
      }),
    ).rejects.toThrow(/extraEnv/);
    expect(fake.calls).toEqual([]);
  });

  it("spawnFile('taskkill', ...) rejects (an internal id)", async () => {
    const fake = fakeExec();
    const spawn = createSpawner({ execFile: fake.exec, platform: 'win32' });
    await expect(
      spawn('taskkill', {
        file: 'C:\\Windows\\System32\\taskkill.exe',
        args: ['/T', '/F', '/PID', '1'],
        cwd: ROOT,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/internal/);
    await expect(
      spawnFile('taskkill', { file: 'C:\\x.exe', args: [], cwd: ROOT, timeoutMs: 1000 }),
    ).rejects.toThrow(/internal/);
    expect(fake.calls).toEqual([]);
  });

  it("the git entry's env equals gitEnv(extraEnv, baseEnv), so a caller never passes a whole environment", async () => {
    const base = {
      ...BASE,
      GIT_DIR: 'C:/elsewhere/.git',
      GIT_EXEC_PATH: 'C:/evil',
      CLAUDECODE: '1',
    };
    const fake = fakeExec((call) => {
      call.done(null, '', '');
    });
    const spawn = createSpawner({ execFile: fake.exec, baseEnv: base, platform: 'win32' });
    await spawn('git', gitRequest({ extraEnv: { GIT_SSH_COMMAND: 'ssh -i key' } }));
    expect(fake.calls[0]?.options['env']).toEqual(gitEnv({ GIT_SSH_COMMAND: 'ssh -i key' }, base));
  });

  it('passes stdin input and the buffer limit', async () => {
    const fake = fakeExec((call) => {
      call.done(null, '', '');
    });
    const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
    await spawn('git', gitRequest({ input: 'hello', maxBuffer: 1234 }));
    expect(fake.calls[0]?.child.stdin.end).toHaveBeenCalledWith('hello');
    expect(fake.calls[0]?.options['maxBuffer']).toBe(1234);
    await spawn('git', gitRequest());
    expect(fake.calls[1]?.child.stdin.end).not.toHaveBeenCalled();
  });

  it('a stdin error (EPIPE after an early exit) is swallowed', async () => {
    const fake = fakeExec((call) => {
      // The child is gone before the input is written: stdin reports EPIPE.
      call.child.stdin.end.mockImplementation(() => {
        call.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      });
      setImmediate(() => {
        call.done(null, '', '');
      });
    });
    const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
    await expect(spawn('git', gitRequest({ input: 'hello' }))).resolves.toMatchObject({
      kind: 'exit',
    });
    // The listener stays after the call, so a late error cannot become an uncaught exception.
    expect(() => fake.calls[0]?.child.stdin.emit('error', new Error('late'))).not.toThrow();
  });

  describe('timeout', () => {
    it('ends the whole tree: taskkill /T /F /PID <pid> inside spawn.ts, then the child is killed', async () => {
      const order: string[] = [];
      const fake = fakeExec((call, index) => {
        if (index === 0) {
          call.child.kill.mockImplementation(() => {
            order.push('kill');
            call.done(killedError(), 'partial', 'warn');
            return true;
          });
        } else {
          order.push(`${call.file} ${call.args.join(' ')}`);
        }
      });
      const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
      const pending = spawn('git', gitRequest({ timeoutMs: 20 }));
      await vi.waitFor(() => {
        expect(fake.calls).toHaveLength(2);
      });
      const taskkill = fake.calls[1];
      expect(taskkill?.file).toBe('D:\\Win\\System32\\taskkill.exe');
      expect(taskkill?.args).toEqual(['/T', '/F', '/PID', '4242']);
      expect(taskkill?.options).toMatchObject({ windowsHide: true, shell: false, timeout: 10_000 });
      expect(order).toEqual(['D:\\Win\\System32\\taskkill.exe /T /F /PID 4242']);
      // The tree goes first; the child is killed once taskkill is done.
      taskkill?.done(null, '', '');
      await expect(pending).resolves.toEqual({
        kind: 'timeout',
        stdout: 'partial',
        stderr: 'warn',
      });
      expect(order[1]).toBe('kill');
    });

    it('a taskkill that times out kills only its own child and never recurses', async () => {
      const fake = fakeExec((call, index) => {
        if (index === 0) {
          call.child.kill.mockImplementation(() => {
            call.done(killedError(), '', '');
            return true;
          });
        }
      });
      const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
      const pending = spawn('git', gitRequest({ timeoutMs: 20 }));
      await vi.waitFor(() => {
        expect(fake.calls).toHaveLength(2);
      });
      // execFile's own timeout (10 s) is what ends a stuck taskkill; it kills that child only.
      expect(fake.calls[1]?.options['timeout']).toBe(10_000);
      fake.calls[1]?.done(killedError(), '', '');
      await expect(pending).resolves.toMatchObject({ kind: 'timeout' });
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[0]?.child.kill).toHaveBeenCalledOnce();
    });

    it('skips taskkill when the child already exited (its pid may be reused)', async () => {
      const fake = fakeExec((call) => {
        call.child.exitCode = 0;
        call.child.kill.mockImplementation(() => {
          call.done(killedError(), '', '');
          return true;
        });
      });
      const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
      await expect(spawn('git', gitRequest({ timeoutMs: 20 }))).resolves.toMatchObject({
        kind: 'timeout',
      });
      expect(fake.calls).toHaveLength(1);
    });

    it('elsewhere, or with an unusable system folder, only the child is killed', async () => {
      for (const [platform, base] of [
        ['linux', BASE],
        ['win32', { ...BASE, SystemRoot: '\\\\server\\share' }],
      ] as const) {
        const fake = fakeExec((call) => {
          call.child.kill.mockImplementation(() => {
            call.done(killedError(), '', '');
            return true;
          });
        });
        const spawn = createSpawner({ execFile: fake.exec, baseEnv: base, platform });
        const file = platform === 'linux' ? 'git' : GIT;
        const cwd = platform === 'linux' ? '/tmp' : ROOT;
        await expect(spawn('git', gitRequest({ file, cwd, timeoutMs: 20 }))).resolves.toMatchObject(
          { kind: 'timeout' },
        );
        expect(fake.calls).toHaveLength(1);
        expect(fake.calls[0]?.child.kill).toHaveBeenCalledOnce();
      }
    });

    it('a call that finishes in time is never killed', async () => {
      const fake = fakeExec((call) => {
        setImmediate(() => {
          call.done(null, 'ok\n', '');
        });
      });
      const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
      const outcome = await spawn('git', gitRequest({ timeoutMs: 60 }));
      expect(outcome).toEqual({ kind: 'exit', code: 0, stdout: 'ok\n', stderr: '' });
      await new Promise((done) => setTimeout(done, 100));
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.child.kill).not.toHaveBeenCalled();
    });

    it('a call that finishes before spawn returns does not trip over the timer', async () => {
      const fake = fakeExec((call) => {
        call.done(null, 'ok\n', '');
      });
      const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
      await expect(spawn('git', gitRequest({ timeoutMs: 20 }))).resolves.toMatchObject({
        kind: 'exit',
      });
      await new Promise((done) => setTimeout(done, 60));
      expect(fake.calls[0]?.child.kill).not.toHaveBeenCalled();
    });
  });

  describe('maps outcomes', () => {
    async function outcomeOf(error: Error | null, stdout = 'out', stderr = 'err') {
      const fake = fakeExec((call) => {
        call.done(error, stdout, stderr);
      });
      const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
      return spawn('git', gitRequest());
    }

    it('exit 0', async () => {
      expect(await outcomeOf(null)).toEqual({
        kind: 'exit',
        code: 0,
        stdout: 'out',
        stderr: 'err',
      });
    });

    it('exit 3 gives { kind: exit, code: 3 }', async () => {
      const error = Object.assign(new Error('Command failed'), { code: 3 });
      expect(await outcomeOf(error)).toEqual({
        kind: 'exit',
        code: 3,
        stdout: 'out',
        stderr: 'err',
      });
    });

    it('a killed child gives timeout', async () => {
      expect(await outcomeOf(killedError())).toEqual({
        kind: 'timeout',
        stdout: 'out',
        stderr: 'err',
      });
    });

    it('ENOENT gives not-found', async () => {
      const error = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
      expect(await outcomeOf(error)).toEqual({ kind: 'not-found' });
    });

    it('anything else gives failed, with the error and the output', async () => {
      const error = Object.assign(new Error('too much'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: true,
      });
      expect(await outcomeOf(error)).toEqual({
        kind: 'failed',
        error,
        stdout: 'out',
        stderr: 'err',
      });
    });

    it('an execFile that throws gives failed', async () => {
      const boom = new Error('invalid argument');
      const exec = (() => {
        throw boom;
      }) as unknown as typeof execFile;
      const spawn = createSpawner({ execFile: exec, baseEnv: BASE, platform: 'win32' });
      expect(await spawn('git', gitRequest())).toEqual({
        kind: 'failed',
        error: boom,
        stdout: '',
        stderr: '',
      });
    });
  });

  describe('git posture', () => {
    it('lists the hardened Task 9 required arguments and ships switched on', () => {
      expect(GIT_REQUIRED_ARGS).toEqual([
        'core.longpaths=true',
        'core.askPass=',
        'core.hooksPath=',
        'core.fsmonitor=false',
        'core.untrackedCache=false',
        'protocol.ext.allow=never',
        'log.showSignature=false',
        ...GITHOOK_EVENTS.map((event) => `hook.${event}.enabled=false`),
        '--no-lazy-fetch',
        '--no-optional-locks',
      ]);
      expect(ENFORCE_GIT_POSTURE).toBe(true);
    });

    const full = [
      '-c',
      'core.longpaths=true',
      '-c',
      'core.askPass=',
      '-c',
      'core.hooksPath=C:\\state\\bin\\no-hooks',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'protocol.ext.allow=never',
      '-c',
      'log.showSignature=false',
      ...GITHOOK_EVENTS.flatMap((event) => ['-c', `hook.${event}.enabled=false`]),
      '--no-lazy-fetch',
      '--no-optional-locks',
      'status',
    ];

    it('with enforceGitPosture a git call lacks GIT_REQUIRED_ARGS and rejects naming the missing ones', async () => {
      const fake = fakeExec();
      const spawn = createSpawner({
        execFile: fake.exec,
        baseEnv: BASE,
        platform: 'win32',
        enforceGitPosture: true,
      });
      const rejected = await spawn(
        'git',
        gitRequest({ args: ['-c', 'core.longpaths=true', 'status'] }),
      ).catch((error: unknown) => error as Error);
      expect(rejected).toBeInstanceOf(Error);
      const text = (rejected as Error).message;
      for (const name of GIT_REQUIRED_ARGS.filter((a) => a !== 'core.longpaths=true')) {
        expect(text).toContain(name);
      }
      expect(text).not.toContain('core.longpaths=true');
      expect(fake.calls).toEqual([]);
    });

    it('a config entry only counts after -c, and core.askPass must stay empty', async () => {
      const fake = fakeExec();
      const spawn = createSpawner({
        execFile: fake.exec,
        baseEnv: BASE,
        platform: 'win32',
        enforceGitPosture: true,
      });
      const bare = full.filter((a) => a !== '-c');
      await expect(spawn('git', gitRequest({ args: bare }))).rejects.toThrow(/core\.longpaths/);
      const askPass = full.map((a) => (a === 'core.askPass=' ? 'core.askPass=helper.exe' : a));
      await expect(spawn('git', gitRequest({ args: askPass }))).rejects.toThrow(/core\.askPass=/);
    });

    it('accepts a call with all required arguments, and other ids are not checked', async () => {
      const fake = fakeExec((call) => {
        call.done(null, '', '');
      });
      const spawn = createSpawner({
        execFile: fake.exec,
        baseEnv: BASE,
        platform: 'win32',
        enforceGitPosture: true,
      });
      await expect(spawn('git', gitRequest({ args: full }))).resolves.toMatchObject({
        kind: 'exit',
      });
      await expect(
        spawn('where-code', { file: WHERE, args: ['code'], cwd: ROOT, timeoutMs: 1000 }),
      ).resolves.toMatchObject({ kind: 'exit' });
    });

    it('allowLazyFetch skips only --no-lazy-fetch while still enforcing all other required args', async () => {
      const fake = fakeExec((call) => {
        call.done(null, '', '');
      });
      const spawn = createSpawner({
        execFile: fake.exec,
        baseEnv: BASE,
        platform: 'win32',
        enforceGitPosture: true,
      });
      const withoutLazyFetch = full
        .filter((a) => a !== '--no-lazy-fetch')
        .map((a) => (a === 'status' ? 'fetch' : a));
      await expect(spawn('git', gitRequest({ args: withoutLazyFetch }))).rejects.toThrow(
        /--no-lazy-fetch/,
      );
      await expect(
        spawn('git', gitRequest({ args: withoutLazyFetch, allowLazyFetch: true })),
      ).resolves.toMatchObject({ kind: 'exit' });

      // Drops the `-c` with its value, so the subcommand stays `fetch`.
      const missingFsmonitor = withoutLazyFetch.filter(
        (a, i, all) => a !== 'core.fsmonitor=false' && all[i + 1] !== 'core.fsmonitor=false',
      );
      await expect(
        spawn('git', gitRequest({ args: missingFsmonitor, allowLazyFetch: true })),
      ).rejects.toThrow(/core\.fsmonitor=false/);
    });

    it('allowLazyFetch is refused unless the subcommand is fetch', async () => {
      const fake = fakeExec((call) => {
        call.done(null, '', '');
      });
      const spawn = createSpawner({
        execFile: fake.exec,
        baseEnv: BASE,
        platform: 'win32',
        enforceGitPosture: true,
      });
      const status = full.filter((a) => a !== '--no-lazy-fetch');
      await expect(
        spawn('git', gitRequest({ args: status, allowLazyFetch: true })),
      ).rejects.toThrow('spawnFile: allowLazyFetch is only allowed for git fetch.');
      await expect(spawn('git', gitRequest({ args: full, allowLazyFetch: true }))).rejects.toThrow(
        'spawnFile: allowLazyFetch is only allowed for git fetch.',
      );
      await expect(
        spawn('where-code', {
          ...gitRequest({ file: 'C:\\Windows\\System32\\where.exe' }),
          allowLazyFetch: true,
        }),
      ).rejects.toThrow('spawnFile: allowLazyFetch is only allowed for git fetch.');
      expect(fake.calls).toEqual([]);
    });

    it('spawnFile itself enforces git posture', async () => {
      await expect(spawnFile('git', gitRequest({ args: ['status'] }))).rejects.toThrow(
        /lacks required arguments/,
      );
    });

    it('without enforceGitPosture a bare git call passes', async () => {
      const fake = fakeExec((call) => {
        call.done(null, '', '');
      });
      const spawn = createSpawner({ execFile: fake.exec, baseEnv: BASE, platform: 'win32' });
      await expect(spawn('git', gitRequest({ args: ['status'] }))).resolves.toMatchObject({
        kind: 'exit',
      });
    });
  });
});
