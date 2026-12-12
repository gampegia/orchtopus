import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ParkRecord } from '../../shared/park-record';
import { resolveDataPaths } from '../data-folder';
import { makeTempDir, type TempDir } from '../store/testing';
import { importParkedDir, readParkedRecords } from './parked';

let temp: TempDir | null = null;

afterEach(() => {
  temp?.remove();
  temp = null;
});

function sampleRecord(id: string): ParkRecord {
  return {
    v: 1,
    id,
    at: '2026-12-01T10:00:00.000Z',
    sessionId: 'upload-fix',
    cwd: 'C:\\work\\acme-app',
    tool: 'Bash',
    toolUseId: `toolu_${id}`,
    inputHash: 'a'.repeat(64),
    commandRedacted: 'git reset --hard',
    ruleIds: ['git-reset-hard'],
    source: 'guard',
    reason: 'app-unreachable',
  };
}

describe('parked spool reader', () => {
  it('reads valid parked records, skips damaged files, and removes imported ones', async () => {
    temp = makeTempDir();
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
    mkdirSync(paths.parkedDir, { recursive: true });
    writeFileSync(join(paths.parkedDir, 'p1.json'), JSON.stringify(sampleRecord('p1')), 'utf8');
    writeFileSync(join(paths.parkedDir, 'broken.json'), '{bad json', 'utf8');

    const { records } = await readParkedRecords(paths);
    expect(records).toHaveLength(1);
    expect(records[0]?.id).toBe('p1');

    const importParked = vi.fn();
    const count = await importParkedDir({ importParked }, paths);
    expect(count).toBe(1);
    expect(importParked).toHaveBeenCalledWith(records);
    expect(existsSync(join(paths.parkedDir, 'p1.json'))).toBe(false);
    expect(existsSync(join(paths.parkedDir, 'broken.json'))).toBe(true);
  });

  it('skips oversize files, invalid schemas, non-files, and symlinks/junctions', async () => {
    temp = makeTempDir();
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
    expect(await readParkedRecords(paths)).toEqual({ records: [], files: [] });

    mkdirSync(paths.parkedDir, { recursive: true });
    const outsideTarget = join(temp.dir, 'outside-target');
    mkdirSync(outsideTarget, { recursive: true });
    writeFileSync(
      join(outsideTarget, 'p-outside.json'),
      JSON.stringify(sampleRecord('p-out')),
      'utf8',
    );

    const oversize = JSON.stringify({
      ...sampleRecord('p-big'),
      commandRedacted: 'x'.repeat(70 * 1024),
    });
    writeFileSync(join(paths.parkedDir, 'oversize.json'), oversize, 'utf8');
    writeFileSync(
      join(paths.parkedDir, 'invalid-schema.json'),
      JSON.stringify({ v: 1, bad: true }),
      'utf8',
    );
    mkdirSync(join(paths.parkedDir, 'subdir.json'), { recursive: true });
    symlinkSync(outsideTarget, join(paths.parkedDir, 'link.json'), 'junction');
    writeFileSync(join(paths.parkedDir, 'p-ok.json'), JSON.stringify(sampleRecord('p-ok')), 'utf8');

    const { records, files } = await readParkedRecords(paths);
    expect(records.map((r) => r.id)).toEqual(['p-ok']);
    expect(files).toEqual([join(paths.parkedDir, 'p-ok.json')]);

    // Symlinked parkedDir itself is skipped fail-closed.
    const symlinkDir = join(temp.dir, 'parked-link');
    symlinkSync(paths.parkedDir, symlinkDir, 'junction');
    expect(await readParkedRecords({ parkedDir: symlinkDir })).toEqual({ records: [], files: [] });
  });
});
