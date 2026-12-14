import { existsSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import { removeLegacyTokenFile } from './token-file';

let temp: TempDir;

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
  temp.remove();
});

describe('removeLegacyTokenFile', () => {
  it('removeLegacyTokenFile deletes api-token once and returns false the second time', async () => {
    const file = temp.file('api-token');
    writeFileSync(file, 'old');
    await expect(removeLegacyTokenFile(file)).resolves.toBe(true);
    expect(existsSync(file)).toBe(false);
    await expect(removeLegacyTokenFile(file)).resolves.toBe(false);
  });
});
