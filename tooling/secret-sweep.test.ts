// Proof of the sweep helper of the e2e secret sweep (plan Task 21): planted seeds are found in
// UTF-8 and UTF-16LE files and in nested folders, clean files are not reported, and a planted
// seed in a log is reported (the negative control the e2e run repeats on its real folders).
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sweepFolders } from '../e2e/helpers/sweep';
import { makeSeeds, seedList } from '../e2e/fixtures/seeds';
import { makeTempDir, type TempDir } from '../src/main/store/testing';

// A file the running app locks cannot be read: the test makes `readFileSync` fail for the files
// it names, with the code Windows gives (EPERM, EBUSY) or the one of a vanished file (ENOENT).
const unreadable = new Map<string, string>();

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    readFileSync: ((path: Parameters<typeof real.readFileSync>[0], ...rest: unknown[]) => {
      const code = unreadable.get(String(path));
      if (code !== undefined) {
        throw Object.assign(new Error(`${code}: ${String(path)}`), { code });
      }
      return (real.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.readFileSync,
  };
});

let temp: TempDir;

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
  unreadable.clear();
  temp.remove();
});

function put(relative: string, content: string | Buffer): string {
  const file = join(temp.dir, relative);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
  return file;
}

describe('sweepFolders', () => {
  it('finds a seed in a UTF-8 file and a UTF-16LE file, and names the encoding', () => {
    const seeds = makeSeeds();
    const plain = put('logs/main.log', `started\nAPI_TOKEN=${seeds.prompt}\n`);
    const wide = put('spool/out.txt', Buffer.from(`password=${seeds.permission}`, 'utf16le'));
    const hits = sweepFolders([temp.dir], seedList(seeds));
    expect(hits).toEqual(
      expect.arrayContaining([
        { file: plain, seed: seeds.prompt, encoding: 'utf8' },
        { file: wide, seed: seeds.permission, encoding: 'utf16le' },
      ]),
    );
    expect(hits).toHaveLength(2);
  });

  it('finds a UTF-16LE seed behind a byte order mark and at an odd offset', () => {
    const seeds = makeSeeds();
    const bom = put(
      'a.txt',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(seeds.danger, 'utf16le')]),
    );
    const odd = put(
      'b.bin',
      Buffer.concat([Buffer.from([0x01]), Buffer.from(seeds.prompt, 'utf16le')]),
    );
    expect(sweepFolders([temp.dir], seedList(seeds))).toEqual(
      expect.arrayContaining([
        { file: bom, seed: seeds.danger, encoding: 'utf16le' },
        { file: odd, seed: seeds.prompt, encoding: 'utf16le' },
      ]),
    );
  });

  it('recurses into nested folders and scans every folder it is given', () => {
    const seeds = makeSeeds();
    const deep = put('a/b/c/d/state.db-wal', `xx${seeds.danger}xx`);
    const second = makeTempDir();
    try {
      const other = join(second.dir, 'user-data', 'Local Storage');
      mkdirSync(other, { recursive: true });
      const file = join(other, 'leveldb.log');
      writeFileSync(file, seeds.permission);
      const hits = sweepFolders([temp.dir, second.dir], seedList(seeds));
      expect(hits.map((hit) => hit.file).sort()).toEqual([deep, file].sort());
    } finally {
      second.remove();
    }
  });

  it('reports nothing for clean files, other seeds and a missing folder', () => {
    const seeds = makeSeeds();
    const another = makeSeeds();
    put('logs/main.log', 'started\nstopped\n');
    put('state.db', Buffer.from([0, 1, 2, 3, 4, 5]));
    put('near.txt', seeds.prompt.slice(0, -1));
    put('other.txt', another.danger);
    expect(sweepFolders([temp.dir, join(temp.dir, 'missing')], seedList(seeds))).toEqual([]);
  });

  it('a planted seed in main.log is reported (negative control)', () => {
    const seeds = makeSeeds();
    put('logs/main.log', 'clean line\n');
    expect(sweepFolders([temp.dir], seedList(seeds))).toEqual([]);
    const log = put('logs/main.log', `clean line\nspawn failed for ${seeds.danger}\n`);
    expect(sweepFolders([temp.dir], seedList(seeds))).toEqual([
      { file: log, seed: seeds.danger, encoding: 'utf8' },
    ]);
  });

  it('seeds are new at each run, long, and share no run of 8 characters', () => {
    const [a, b] = [makeSeeds(), makeSeeds()];
    const all = [...seedList(a), ...seedList(b)];
    expect(new Set(all).size).toBe(6);
    for (const seed of all) expect(seed.length).toBeGreaterThanOrEqual(32);
    // Only the random part is compared: the labels (`prompt-`, `danger-`) are fixed words.
    const random = all.map((seed) => seed.slice(seed.indexOf('-') + 1));
    const shares = (x: string, y: string): boolean => {
      for (let at = 0; at + 8 <= x.length; at += 1)
        if (y.includes(x.slice(at, at + 8))) return true;
      return false;
    };
    for (const [i, x] of random.entries()) {
      for (const y of random.slice(i + 1))
        expect(shares(x, y), `seeds ${String(i)} and another`).toBe(false);
    }
  });

  describe('a file that cannot be read', () => {
    it('fails the sweep with the file error unless the caller says it may be locked', () => {
      const seeds = makeSeeds();
      const locked = put('electron/LOCK', 'x');
      unreadable.set(locked, 'EBUSY');
      expect(() => sweepFolders([temp.dir], seedList(seeds))).toThrow(/EBUSY/);
    });

    it('goes on with the other files and names the locked one to onUnreadable', () => {
      const seeds = makeSeeds();
      const locked = put('electron/LOCK', 'x');
      const leaked = put('logs/main.log', seeds.danger);
      unreadable.set(locked, 'EPERM');
      const seen: string[] = [];
      const hits = sweepFolders([temp.dir], seedList(seeds), {
        onUnreadable: (file, error) =>
          seen.push(`${file}|${(error as NodeJS.ErrnoException).code ?? ''}`),
      });
      expect(seen).toEqual([`${locked}|EPERM`]);
      expect(hits).toEqual([{ file: leaked, seed: seeds.danger, encoding: 'utf8' }]);
    });

    it('ignores a file that vanished while the sweep ran, even without onUnreadable', () => {
      const seeds = makeSeeds();
      const gone = put('tmp/gone.txt', 'x');
      unreadable.set(gone, 'ENOENT');
      expect(sweepFolders([temp.dir], seedList(seeds))).toEqual([]);
    });
  });

  it('fails when it meets a junction: what it points to is not scanned, so it is not skipped quietly', () => {
    const seeds = makeSeeds();
    const target = makeTempDir();
    try {
      writeFileSync(join(target.dir, 'leak.txt'), seeds.prompt);
      const link = join(temp.dir, 'worktrees-link');
      symlinkSync(target.dir, link, 'junction');
      expect(() => sweepFolders([temp.dir], seedList(seeds))).toThrow(/links.*worktrees-link/);
    } finally {
      target.remove();
    }
  });

  it('an empty seed is refused: it would match every file', () => {
    expect(() => sweepFolders([temp.dir], [''])).toThrow('empty seed');
  });
});
