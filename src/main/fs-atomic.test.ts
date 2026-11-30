import type { PathLike } from 'node:fs';
import { mkdtemp, readdir, readFile, rename as realRename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from './fs-atomic';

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
    await expect(writeFileAtomic(file, 'x', { rename })).rejects.toThrow('nope');
    expect(await readdir(dir)).toEqual([]);
  });

  it('the temp name has 32 hex characters', async () => {
    const file = join(dir, 'data.txt');
    const seen: string[] = [];
    const rename = vi.fn((from: PathLike, to: PathLike) => {
      seen.push(String(from));
      return realRename(from, to);
    });
    await writeFileAtomic(file, 'x', { rename });
    expect(seen[0]).toMatch(/data\.txt\.[0-9a-f]{32}\.tmp$/);
  });
});
