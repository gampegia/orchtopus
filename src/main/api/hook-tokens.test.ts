import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOOK_TOKEN_PATTERN } from '../../shared/capabilities';
import { hookTokenFile, resolveDataPaths, type DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';
import { makeTempDir, type TempDir } from '../store/testing';
import { createHookTokens } from './hook-tokens';

vi.mock('../fs-atomic', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs-atomic')>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) };
});

let temp: TempDir;
let paths: DataPaths;

beforeEach(() => {
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
  mkdirSync(paths.secretDir, { recursive: true });
});

afterEach(() => {
  vi.mocked(writeFileAtomic).mockClear();
  temp.remove();
});

describe('createHookTokens', () => {
  it('issue writes hook-<session id> with 64 hex inside the secret folder through writeFileAtomic', async () => {
    const tokens = createHookTokens({ paths });
    const token = await tokens.issue('upload-fix');
    expect(token).toMatch(HOOK_TOKEN_PATTERN);
    const file = hookTokenFile(paths, 'upload-fix');
    expect(file.startsWith(paths.secretDir)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(token);
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledWith(file, token);
  });

  it('sessionFor finds the session of a token and null for any other value', async () => {
    const tokens = createHookTokens({ paths });
    const a = await tokens.issue('upload-fix');
    const b = await tokens.issue('report-export');
    expect(tokens.sessionFor(a)).toBe('upload-fix');
    expect(tokens.sessionFor(b)).toBe('report-export');
    for (const other of [
      null,
      '',
      'x',
      randomBytes(32).toString('hex'),
      a.toUpperCase(),
      `${a} `,
    ]) {
      expect(tokens.sessionFor(other)).toBeNull();
    }
  });

  it('revoke deletes the file and the lookup', async () => {
    const tokens = createHookTokens({ paths });
    const token = await tokens.issue('upload-fix');
    await tokens.revoke('upload-fix');
    expect(existsSync(hookTokenFile(paths, 'upload-fix'))).toBe(false);
    expect(tokens.sessionFor(token)).toBeNull();
    // A second revoke is harmless.
    await tokens.revoke('upload-fix');
  });

  it('load keeps existing tokens and issues missing ones', async () => {
    const first = createHookTokens({ paths });
    const kept = await first.issue('upload-fix');
    // A damaged file counts as missing.
    writeFileSync(hookTokenFile(paths, 'image-resize'), 'not a token');
    const second = createHookTokens({ paths });
    await second.load(['upload-fix', 'report-export', 'image-resize']);
    expect(second.sessionFor(kept)).toBe('upload-fix');
    const issued = readFileSync(hookTokenFile(paths, 'report-export'), 'utf8');
    expect(second.sessionFor(issued)).toBe('report-export');
    const repaired = readFileSync(hookTokenFile(paths, 'image-resize'), 'utf8');
    expect(repaired).toMatch(HOOK_TOKEN_PATTERN);
    expect(second.sessionFor(repaired)).toBe('image-resize');
  });

  it('rewriteAll gives every session a new token', async () => {
    const tokens = createHookTokens({ paths });
    const a = await tokens.issue('upload-fix');
    const b = await tokens.issue('report-export');
    await tokens.rewriteAll(['upload-fix', 'report-export']);
    expect(tokens.sessionFor(a)).toBeNull();
    expect(tokens.sessionFor(b)).toBeNull();
    const newA = readFileSync(hookTokenFile(paths, 'upload-fix'), 'utf8');
    expect(newA).not.toBe(a);
    expect(tokens.sessionFor(newA)).toBe('upload-fix');
  });

  it('a session id with .. is refused', async () => {
    const tokens = createHookTokens({ paths });
    await expect(tokens.issue('..')).rejects.toThrow(/invalid session id/);
    await expect(tokens.issue('../upload-fix')).rejects.toThrow(/invalid session id/);
  });

  it('load and rewriteAll skip an unsafe id, report it and keep the other sessions', async () => {
    const tokens = createHookTokens({ paths });
    await expect(tokens.load(['upload-fix', '..', 'report-export'])).resolves.toEqual({
      failed: ['..'],
    });
    for (const id of ['upload-fix', 'report-export']) {
      expect(tokens.sessionFor(readFileSync(hookTokenFile(paths, id), 'utf8'))).toBe(id);
    }
    await expect(tokens.rewriteAll(['..', 'upload-fix'])).resolves.toEqual({ failed: ['..'] });
    const rewritten = readFileSync(hookTokenFile(paths, 'upload-fix'), 'utf8');
    expect(tokens.sessionFor(rewritten)).toBe('upload-fix');
  });

  it('load reports a token file it cannot read and still loads the sessions after it', async () => {
    // A folder in place of the token file makes the read fail (as EPERM from a scanner would).
    mkdirSync(hookTokenFile(paths, 'upload-fix'));
    const tokens = createHookTokens({ paths });
    await expect(tokens.load(['upload-fix', 'report-export'])).resolves.toEqual({
      failed: ['upload-fix'],
    });
    const later = readFileSync(hookTokenFile(paths, 'report-export'), 'utf8');
    expect(tokens.sessionFor(later)).toBe('report-export');
  });
});
