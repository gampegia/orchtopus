// Proof of the sweep helper of the e2e secret sweep (plan Task 21): planted seeds are found in
// UTF-8 and UTF-16LE files and in nested folders, clean files are not reported, and a planted
// seed in a log is reported (the negative control the e2e run repeats on its real folders).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sweepFolders } from '../e2e/helpers/sweep';
import { makeSeeds, seedList } from '../e2e/fixtures/seeds';
import { makeTempDir, type TempDir } from '../src/main/store/testing';

let temp: TempDir;

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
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

  it('seeds are new at each run, long, and share no part', () => {
    const [a, b] = [makeSeeds(), makeSeeds()];
    const all = [...seedList(a), ...seedList(b)];
    expect(new Set(all).size).toBe(6);
    for (const seed of all) expect(seed.length).toBeGreaterThanOrEqual(32);
  });

  it('an empty seed is refused: it would match every file', () => {
    expect(() => sweepFolders([temp.dir], [''])).toThrow('empty seed');
  });
});
