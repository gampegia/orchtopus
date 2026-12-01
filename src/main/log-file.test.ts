import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openLogFile } from './log-file';
import { makeTempDir, type TempDir } from './store/testing';

let temp: TempDir;
let folder: string;

beforeEach(() => {
  temp = makeTempDir();
  folder = join(temp.dir, 'logs');
});

afterEach(() => {
  temp.remove();
});

const AT = new Date('2026-11-30T09:00:00.000Z');
const deps = { now: () => AT };

describe('openLogFile', () => {
  it('writes one ISO-timestamped line per message to <state>/logs/main.log', () => {
    const file = openLogFile(folder, deps);
    file.log('Startup began');
    file.log('API listens');
    file.close();
    expect(file.path).toBe(join(folder, 'main.log'));
    expect(readFileSync(file.path, 'utf8')).toBe(
      '2026-11-30T09:00:00.000Z Startup began\n2026-11-30T09:00:00.000Z API listens\n',
    );
  });

  it('indents continuation lines of a multi-line message', () => {
    const file = openLogFile(folder, deps);
    file.log('Failed\nat first (a.ts:1)\r\nat second (b.ts:2)');
    file.close();
    expect(readFileSync(file.path, 'utf8')).toBe(
      '2026-11-30T09:00:00.000Z Failed\n  at first (a.ts:1)\n  at second (b.ts:2)\n',
    );
  });

  it('redacts before writing', () => {
    // Built at runtime so no literal credential sits in the source.
    const password = ['FAKE', 'PASSWORD'].join('_');
    const bearer = ['FAKE', 'TOKEN', '123'].join('_');
    const own = ['own', 'api', 'value', '42'].join('-');
    const file = openLogFile(folder, { ...deps, secrets: () => [own] });
    file.log(`clone https://user:${password}@example.com/x failed`);
    file.log(`sent Authorization: Bearer ${bearer}`);
    file.log(`the app token ${own} leaked`);
    file.close();
    const text = readFileSync(file.path, 'utf8');
    expect(text).not.toContain(password);
    expect(text).not.toContain(bearer);
    expect(text).not.toContain(own);
    expect(text).toContain('clone https://');
  });

  it('at open moves main.log to main.prev.log and replaces an older prev', () => {
    const first = openLogFile(folder, deps);
    first.log('first run');
    first.close();
    writeFileSync(join(folder, 'main.prev.log'), 'older run\n');
    const second = openLogFile(folder, deps);
    second.log('second run');
    second.close();
    expect(second.prevPath).toBe(join(folder, 'main.prev.log'));
    expect(readFileSync(second.prevPath, 'utf8')).toContain('first run');
    expect(readFileSync(second.prevPath, 'utf8')).not.toContain('older run');
    expect(readFileSync(second.path, 'utf8')).toContain('second run');
    expect(readFileSync(second.path, 'utf8')).not.toContain('first run');
  });

  it('keeps main.prev.log and keeps appending to main.log when the rename fails', () => {
    const first = openLogFile(folder, deps);
    first.log('first run');
    first.close();
    writeFileSync(join(folder, 'main.prev.log'), 'older run\n');
    const busy = Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    const second = openLogFile(folder, {
      ...deps,
      rename: () => {
        throw busy;
      },
    });
    second.log('second run');
    second.close();
    expect(readFileSync(second.prevPath, 'utf8')).toBe('older run\n');
    const text = readFileSync(second.path, 'utf8');
    expect(text).toContain('first run');
    expect(text).toContain('second run');
  });

  it('two opens keep exactly main.log and main.prev.log', () => {
    openLogFile(folder, deps).close();
    openLogFile(folder, deps).close();
    openLogFile(folder, deps).close();
    expect(readdirSync(folder).sort()).toEqual(['main.log', 'main.prev.log']);
  });

  it('does not throw when the folder cannot be created', () => {
    const blocker = join(temp.dir, 'not-a-folder');
    writeFileSync(blocker, 'a file');
    const file = openLogFile(blocker, deps);
    expect(() => {
      file.log('still fine');
      file.close();
    }).not.toThrow();
    expect(existsSync(file.path)).toBe(false);
  });
});
