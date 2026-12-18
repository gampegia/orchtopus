import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SIGNATURE_TTL_S as SHARED_SIGNATURE_TTL_S } from '../shared/signed-types';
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
    const match = /^export\s+(?:const\s+([A-Z0-9_]+)|\{\s*([A-Z0-9_]+)\s*\})/.exec(line);
    const name = match?.[1] ?? match?.[2];
    if (name === undefined) return;
    const above = (lines[index - 1] ?? '').trim();
    if (!/^(\/\*\*|\/\/)\s*[DO]\b/.test(above)) missing.push(name);
  });
  return missing;
}

/** The one module timings.ts may import from: pure, so the helper and the guard bundle it. */
const ALLOWED_IMPORTS = ['../shared/signed-types'];

/** Every module specifier the file names that is not allowed. */
function importViolations(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return patterns
    .flatMap((pattern) => [...source.matchAll(pattern)].map((m) => m[1] ?? ''))
    .filter((specifier) => !ALLOWED_IMPORTS.includes(specifier));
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
      HOLD_MAX_AGE_MS: 10_000,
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

  it('the file imports only the pure signed-types module', () => {
    expect(importViolations(SOURCE_FILE)).toEqual([]);
  });

  it('the import check fails on a copy with another import', () => {
    const source = readFileSync(SOURCE_FILE, 'utf8');
    const withImport = plant('with-import.ts', `import { join } from 'node:path';\n${source}`);
    expect(importViolations(withImport)).toEqual(['node:path']);
    const withRequire = plant('with-require.ts', `${source}\nconst fs = require('node:fs');\n`);
    expect(importViolations(withRequire)).toEqual(['node:fs']);
  });

  it('SIGNATURE_TTL_S is the shared constant, re-exported', () => {
    expect(timings.SIGNATURE_TTL_S).toBe(SHARED_SIGNATURE_TTL_S);
  });

  it('the source comment check also reads a re-export line', () => {
    const source = readFileSync(SOURCE_FILE, 'utf8');
    const stripped = source.replace(/^(\/\*\*|\/\/).*\r?\n(?=export \{ SIGNATURE_TTL_S \})/m, '');
    expect(stripped).not.toBe(source);
    expect(unlabelledExports(plant('no-comment-reexport.ts', stripped))).toEqual([
      'SIGNATURE_TTL_S',
    ]);
  });
});
