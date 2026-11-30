import type { PathLike } from 'node:fs';
import { mkdtemp, readdir, readFile, rename as realRename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RENAME_TRIES, writeFileAtomic } from './fs-atomic';

const rmControl = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: (...args: Parameters<typeof actual.rm>) =>
      rmControl.fail
        ? Promise.reject(Object.assign(new Error('rm busy'), { code: 'EPERM' }))
        : actual.rm(...args),
  };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orchtopus-atomic-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('two concurrent writes from one process both succeed and the file parses', async () => {
    const file = join(dir, 'api.json');
    await Promise.all([
      writeFileAtomic(file, JSON.stringify({ port: 1 })),
      writeFileAtomic(file, JSON.stringify({ port: 2 })),
    ]);
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { port: number };
    expect([1, 2]).toContain(parsed.port);
    expect(await readdir(dir)).toEqual(['api.json']);
  });

  it('a busy rename is retried', async () => {
    const file = join(dir, 'data.txt');
    let calls = 0;
    const rename = vi.fn((from: PathLike, to: PathLike) => {
      calls++;
      if (calls <= 2) return Promise.reject(Object.assign(new Error('busy'), { code: 'EPERM' }));
      return realRename(from, to);
    });
    await writeFileAtomic(file, 'hello', { rename });
    expect(calls).toBe(3);
    expect(await readFile(file, 'utf8')).toBe('hello');
  });

  it('the temp file is gone after a failed rename', async () => {
    const file = join(dir, 'data.txt');
    const rename = vi.fn(() =>
      Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' })),
    );
    await writeFile(file, 'old');
    await expect(writeFileAtomic(file, 'x', { rename })).rejects.toThrow('nope');
    expect(await readdir(dir)).toEqual(['data.txt']);
    expect(await readFile(file, 'utf8')).toBe('old');
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('a failing cleanup still surfaces the rename error', async () => {
    const file = join(dir, 'data.txt');
    const rename = vi.fn(() =>
      Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' })),
    );
    rmControl.fail = true;
    try {
      await expect(writeFileAtomic(file, 'x', { rename })).rejects.toThrow('nope');
    } finally {
      rmControl.fail = false;
    }
  });

  it('gives up after RENAME_TRIES busy attempts', async () => {
    const file = join(dir, 'data.txt');
    const rename = vi.fn(() => Promise.reject(Object.assign(new Error('busy'), { code: 'EPERM' })));
    await expect(writeFileAtomic(file, 'x', { rename })).rejects.toThrow('busy');
    expect(rename).toHaveBeenCalledTimes(RENAME_TRIES);
    expect(RENAME_TRIES).toBe(20);
  });

  it.each(['EBUSY', 'EACCES'])('%s is retried', async (code) => {
    const file = join(dir, 'data.txt');
    let calls = 0;
    const rename = vi.fn((from: PathLike, to: PathLike) => {
      calls++;
      if (calls === 1) return Promise.reject(Object.assign(new Error('busy'), { code }));
      return realRename(from, to);
    });
    await writeFileAtomic(file, 'ok', { rename });
    expect(calls).toBe(2);
  });

  it('round-trips a Buffer byte for byte', async () => {
    const file = join(dir, 'data.bin');
    const data = Buffer.from([0, 255, 10, 13, 128]);
    await writeFileAtomic(file, data);
    expect((await readFile(file)).equals(data)).toBe(true);
  });

  it('the temp name has 32 hex characters', async () => {
    const file = join(dir, 'data.txt');
    const seen: string[] = [];
    const rename = vi.fn((from: PathLike, to: PathLike) => {
      seen.push(String(from));
      return realRename(from, to);
    });
    await writeFileAtomic(file, 'x', { rename });
    const temp = seen[0] ?? '';
    expect(temp.startsWith(`${file}.`)).toBe(true);
    expect(temp.slice(file.length + 1)).toMatch(/^[0-9a-f]{32}\.tmp$/);
  });
});
