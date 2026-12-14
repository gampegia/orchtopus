import { win32 } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnFile } from '../process/spawn';
import { systemRootDir } from '../system-root';
import { defaultAclTools } from './acl';

// Every outcome of the registry is driven by a fake; no process starts.
vi.mock('../process/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../process/spawn')>();
  return { ...actual, spawnFile: vi.fn() };
});

const spawn = vi.mocked(spawnFile);
const SYSTEM32 = win32.join(systemRootDir(), 'System32');
const DIR = 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus\\secret';

afterEach(() => {
  spawn.mockReset();
});

describe('acl tools on registry outcomes', () => {
  it('runs whoami and icacls from System32 with the folder of the file as cwd', async () => {
    spawn.mockResolvedValueOnce({
      kind: 'exit',
      code: 0,
      stdout: '"host\\demo","S-1-5-21-1-2-3-1001"\r\n',
      stderr: '',
    });
    spawn.mockResolvedValueOnce({ kind: 'exit', code: 0, stdout: '', stderr: '' });
    const tools = defaultAclTools();
    expect(await tools.currentSid()).toBe('S-1-5-21-1-2-3-1001');
    await tools.reset(DIR);
    expect(spawn.mock.calls).toEqual([
      [
        'whoami',
        {
          file: win32.join(SYSTEM32, 'whoami.exe'),
          args: ['/user', '/fo', 'csv', '/nh'],
          cwd: SYSTEM32,
          timeoutMs: 15_000,
        },
      ],
      [
        'icacls',
        {
          file: win32.join(SYSTEM32, 'icacls.exe'),
          args: [DIR, '/reset', '/q'],
          cwd: SYSTEM32,
          timeoutMs: 15_000,
        },
      ],
    ]);
  });

  it('a non-zero exit rejects with the code and stderr', async () => {
    spawn.mockResolvedValueOnce({
      kind: 'exit',
      code: 5,
      stdout: '',
      stderr: 'Access is denied.\r\n',
    });
    await expect(defaultAclTools().reset(DIR)).rejects.toThrow(
      'icacls.exe exited with code 5: Access is denied.',
    );
  });

  it('a timeout rejects with the literal message', async () => {
    spawn.mockResolvedValueOnce({ kind: 'timeout', stdout: '', stderr: '' });
    await expect(defaultAclTools().currentSid()).rejects.toThrow('whoami.exe timed out');
  });

  it('a missing program rejects with the literal message', async () => {
    spawn.mockResolvedValueOnce({ kind: 'not-found' });
    await expect(defaultAclTools().grant(DIR, 'S-1-5-21-1')).rejects.toThrow(
      'icacls.exe was not found',
    );
  });

  it('whoami output without a SID rejects with the literal message', async () => {
    spawn.mockResolvedValueOnce({ kind: 'exit', code: 0, stdout: 'no sid here', stderr: '' });
    await expect(defaultAclTools().currentSid()).rejects.toThrow(
      'could not read the current user SID',
    );
  });
});
