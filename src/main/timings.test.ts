import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as timings from './timings';

const SOURCE_FILE = join(__dirname, 'timings.ts');
const temp = mkdtempSync(join(tmpdir(), 'orchtopus-timings-'));

afterAll(() => {
  rmSync(temp, { recursive: true, force: true });
});

/** Exports whose comment right above does not start with a D or O source label. */
function unlabelledExports(file: string): string[] {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const missing: string[] = [];
  lines.forEach((line, index) => {
    const name = /^export\s+const\s+([A-Z0-9_]+)/.exec(line)?.[1];
    if (name === undefined) return;
    const above = (lines[index - 1] ?? '').trim();
    if (!/^(\/\*\*|\/\/)\s*[DO]\b/.test(above)) missing.push(name);
  });
  return missing;
}

function hasImport(file: string): boolean {
  return /^\s*import\b|\brequire\(|\bimport\(|^\s*export\s+.*\bfrom\s+['"]/m.test(
    readFileSync(file, 'utf8'),
  );
}

function plant(name: string, text: string): string {
  const file = join(temp, name);
  writeFileSync(file, text);
  return file;
}

describe('timings', () => {
  it('has every value of the plan', () => {
    expect({ ...timings }).toEqual({
      HOOK_TIMEOUT_S: 600,
      PARK_MARGIN_S: 30,
      POLL_S: 20,
      HOLD_DEADLINE_S: 570,
      RELEASE_TTL_S: 300,
      SIGNATURE_TTL_S: 60,
      STALL_AFTER_S: 600,
      REJOIN_S: 40,
      PTY_TYPING_PAUSE_S: 5,
      RELEASE_CLAIM_GRACE_S: 10,
      RELEASE_CLAIM_GRACE_ON: false,
      HOLD_MS: 1000,
      BASH_DEFAULT_LIMIT_S: 120,
      TERMINAL_ONLY_AFTER_S: 2,
      HEARTBEAT_LOG_EVERY_S: 60,
    });
    expect(timings.HOLD_DEADLINE_S).toBe(timings.HOOK_TIMEOUT_S - timings.PARK_MARGIN_S);
    expect(timings.REJOIN_S).toBe(2 * timings.POLL_S);
  });

  it('every export has a source comment starting with D or O', () => {
    expect(unlabelledExports(SOURCE_FILE)).toEqual([]);
  });

  it('the source comment check fails on a copy without a comment', () => {
    const source = readFileSync(SOURCE_FILE, 'utf8');
    const stripped = source.replace(/^(\/\*\*|\/\/).*\r?\n(?=export const POLL_S\b)/m, '');
    expect(stripped).not.toBe(source);
    expect(unlabelledExports(plant('no-comment.ts', stripped))).toEqual(['POLL_S']);
  });

  it('the file has no import', () => {
    expect(hasImport(SOURCE_FILE)).toBe(false);
  });

  it('the import check fails on a copy with an import', () => {
    const source = readFileSync(SOURCE_FILE, 'utf8');
    expect(hasImport(plant('with-import.ts', `import { join } from 'node:path';\n${source}`))).toBe(
      true,
    );
    expect(hasImport(plant('with-require.ts', `${source}\nconst fs = require('node:fs');\n`))).toBe(
      true,
    );
  });
});
