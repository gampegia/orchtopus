import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installGuard } from './install';
import {
  checkIntegrity,
  GuardIntegrityError,
  prepareGuardForStart,
  type EventSink,
} from './integrity';
import { absPath, readGuardBundle } from './manifest';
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

function sink(): { emit: EventSink; events: { type: string; payload: unknown }[] } {
  const events: { type: string; payload: unknown }[] = [];
  const emit = ((type: string, payload: unknown) => {
    events.push({ type, payload });
  }) as EventSink;
  return { emit, events };
}

describe('checkIntegrity', () => {
  it('is ok right after the install; Claude Code type files do not count', async () => {
    fx = guardFixture();
    const manifest = await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const types = join(fx.paths.guardDir, '.claude-plugin', 'types');
    mkdirSync(types, { recursive: true });
    writeFileSync(join(types, 'mods.d.ts'), 'export {};\n');
    expect(await checkIntegrity(fx.paths, manifest, KEY_PEM)).toEqual({ ok: true });
  });

  it.each([
    'mods\\orchtopus-guard\\hooks\\register.mjs',
    'mods\\orchtopus-guard\\.claude-plugin\\plugin.json',
    'bin\\orchtopus-hook.cmd',
    'bin\\hook-helper.js',
    'bin\\web-tree-sitter.wasm',
    'bin\\tree-sitter-powershell.wasm',
    'bin\\decision-key.pub',
  ])('reports a change of %s', async (key) => {
    fx = guardFixture();
    const manifest = await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    writeFileSync(absPath(fx.paths, key), 'changed by acme-app');
    expect(await checkIntegrity(fx.paths, manifest, KEY_PEM)).toEqual({
      ok: false,
      changed: [key],
    });
  });

  it('reports a missing file, an extra hook file and a key that is not the one in memory', async () => {
    fx = guardFixture();
    const manifest = await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    rmSync(absPath(fx.paths, 'bin\\hook-helper.js'));
    writeFileSync(join(fx.paths.guardDir, 'hooks', 'extra.mjs'), 'export {};');
    const result = await checkIntegrity(fx.paths, manifest, `${KEY_PEM}x`);
    expect(result).toEqual({
      ok: false,
      changed: [
        'bin\\decision-key.pub',
        'bin\\hook-helper.js',
        'mods\\orchtopus-guard\\hooks\\extra.mjs',
      ],
    });
  });
});

describe('prepareGuardForStart', () => {
  it('restores from the bundle and appends guard.restored with the file names', async () => {
    fx = guardFixture();
    await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const bundle = await readGuardBundle(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const register = absPath(fx.paths, 'mods\\orchtopus-guard\\hooks\\register.mjs');
    writeFileSync(register, 'export function register(on) { /* acme-app */ }');
    writeFileSync(join(fx.paths.guardDir, 'hooks', 'extra.mjs'), 'export {};');
    const { emit, events } = sink();
    await prepareGuardForStart(fx.paths, bundle, emit);
    expect(events).toEqual([
      {
        type: 'guard.restored',
        payload: {
          files: [
            'mods\\orchtopus-guard\\hooks\\register.mjs',
            'mods\\orchtopus-guard\\hooks\\extra.mjs',
          ],
        },
      },
    ]);
    expect(readFileSync(register)).toEqual(
      bundle.files.get('mods\\orchtopus-guard\\hooks\\register.mjs'),
    );
  });

  it('emits nothing when the guard is intact', async () => {
    fx = guardFixture();
    await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const bundle = await readGuardBundle(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const { emit, events } = sink();
    await prepareGuardForStart(fx.paths, bundle, emit);
    expect(events).toEqual([]);
  });

  it('throws GuardIntegrityError when a restore fails', async () => {
    fx = guardFixture();
    const bundle = await readGuardBundle(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    const { emit, events } = sink();
    const write = (): Promise<void> => Promise.reject(new Error('EPERM'));
    await expect(prepareGuardForStart(fx.paths, bundle, emit, { write })).rejects.toBeInstanceOf(
      GuardIntegrityError,
    );
    expect(events).toEqual([]);
  });
});
