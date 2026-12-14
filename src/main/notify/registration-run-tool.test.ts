import { win32 } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnFile } from '../process/spawn';
import { systemRootDir } from '../system-root';
import { defaultRunTool } from './registration';

// Every outcome of the registry is driven by a fake; no process starts.
vi.mock('../process/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../process/spawn')>();
  return { ...actual, spawnFile: vi.fn() };
});

const spawn = vi.mocked(spawnFile);
const REG = win32.join(systemRootDir(), 'System32', 'reg.exe');

afterEach(() => {
  spawn.mockReset();
});

describe('defaultRunTool outcomes', () => {
  it('runs reg through the registry with the folder of the file as cwd', async () => {
    spawn.mockResolvedValueOnce({ kind: 'exit', code: 0, stdout: 'done', stderr: '' });
    await expect(defaultRunTool(REG, ['query', 'HKCU\\Software'])).resolves.toEqual({
      code: 0,
      output: 'done',
    });
    expect(spawn.mock.lastCall).toEqual([
      'reg',
      { file: REG, args: ['query', 'HKCU\\Software'], cwd: win32.dirname(REG), timeoutMs: 15_000 },
    ]);
  });

  it('a non-zero exit resolves with the code and the joined output', async () => {
    spawn.mockResolvedValueOnce({ kind: 'exit', code: 1, stdout: 'out ', stderr: 'ERROR: x\r\n' });
    await expect(defaultRunTool(REG, ['query', 'HKCU\\None'])).resolves.toEqual({
      code: 1,
      output: 'out ERROR: x',
    });
  });

  it('a timeout rejects with the literal message', async () => {
    spawn.mockResolvedValueOnce({ kind: 'timeout', stdout: '', stderr: '' });
    await expect(defaultRunTool(REG, [])).rejects.toThrow('reg.exe timed out after 15000 ms');
  });

  it('a missing program rejects with the literal message', async () => {
    spawn.mockResolvedValueOnce({ kind: 'not-found' });
    await expect(defaultRunTool(REG, [])).rejects.toThrow(`Program not found: ${REG}`);
  });

  it('a failed start rejects with the registry error', async () => {
    spawn.mockResolvedValueOnce({
      kind: 'failed',
      error: new Error('spawn EACCES'),
      stdout: '',
      stderr: '',
    });
    await expect(defaultRunTool(REG, [])).rejects.toThrow('spawn EACCES');
  });
});
