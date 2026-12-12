import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGuard, writeBundle, type WriteFile } from './install';
import { absPath, readGuardBundle, sha256 } from './manifest';
import {
  BIN_FILES,
  BLOCKS_DIR,
  guardFixture,
  KEY_PEM,
  type GuardFixture,
} from './testing/guard-fixture';

let fx: GuardFixture;

afterEach(() => {
  fx.temp.remove();
});

describe('installGuard', () => {
  it('refuses a bundle without the launcher, the helper or the wasm files', async () => {
    fx = guardFixture();
    for (const key of [
      'bin\\orchtopus-hook.cmd',
      'bin\\hook-helper.js',
      'bin\\web-tree-sitter.wasm',
      'bin\\tree-sitter-powershell.wasm',
    ]) {
      const without = Object.fromEntries(
        Object.entries(BIN_FILES).filter(([name]) => name !== key),
      );
      await expect(
        installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, without),
      ).rejects.toThrow(key);
    }
  });

  it('writes every file and returns the manifest from the bundle', async () => {
    fx = guardFixture();
    const manifest = await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    expect(Object.keys(manifest.files).sort()).toEqual(
      [
        'bin\\decision-key.pub',
        'bin\\hook-helper.js',
        'bin\\orchtopus-hook.cmd',
        'bin\\tree-sitter-powershell.wasm',
        'bin\\web-tree-sitter.wasm',
        'mods\\orchtopus-guard\\.claude-plugin\\plugin.json',
        'mods\\orchtopus-guard\\hooks\\hooks.json',
        'mods\\orchtopus-guard\\hooks\\register.mjs',
      ].sort(),
    );
    for (const [key, hash] of Object.entries(manifest.files)) {
      expect(sha256(readFileSync(absPath(fx.paths, key)))).toBe(hash);
    }
    expect(manifest.files['bin\\decision-key.pub']).toBe(sha256(KEY_PEM));
    const plugin = JSON.parse(
      readFileSync(join(fx.paths.guardDir, '.claude-plugin', 'plugin.json'), 'utf8'),
    ) as { name: string; version: string };
    expect(plugin).toMatchObject({ name: 'orchtopus-guard', version: manifest.guardVersion });
  });

  it('writes through the given atomic writer, and only files whose bytes differ', async () => {
    fx = guardFixture();
    const bundle = await readGuardBundle(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const write = vi.fn<WriteFile>(() => Promise.resolve());
    await writeBundle(fx.paths, bundle, undefined, write);
    expect(write).toHaveBeenCalledTimes(bundle.files.size);
    await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const again = vi.fn<WriteFile>(() => Promise.resolve());
    expect(await writeBundle(fx.paths, bundle, undefined, again)).toEqual([]);
    expect(again).not.toHaveBeenCalled();
  });

  it('absPath rejects keys that traverse outside stateRoot', () => {
    fx = guardFixture();
    for (const bad of ['', '..\\evil', 'bin\\..\\evil', '\\bin\\x', 'bin/x', 'C:\\evil']) {
      expect(() => absPath(fx.paths, bad)).toThrow();
    }
  });
});
