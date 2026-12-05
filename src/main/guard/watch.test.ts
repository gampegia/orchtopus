import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installGuard } from './install';
import type { EventSink } from './integrity';
import { absPath, readGuardBundle, sha256, type GuardBundle } from './manifest';
import {
  BIN_FILES,
  BLOCKS_DIR,
  guardFixture,
  KEY_PEM,
  type GuardFixture,
} from './testing/guard-fixture';
import { nodeWatch, watchIntegrity, type IntegrityWatch, type WatchFn } from './watch';

const REGISTER = 'mods\\orchtopus-guard\\hooks\\register.mjs';

let fx: GuardFixture;
let watching: IntegrityWatch | null = null;

afterEach(() => {
  watching?.close();
  watching = null;
  fx.temp.remove();
});

/** A watcher the test fires by hand; it records which folders are watched. */
function fakeWatch(): {
  watch: WatchFn;
  fire: (dir: string) => void;
  armed: string[];
} {
  const listeners = new Map<string, (file: string) => void>();
  const armed: string[] = [];
  return {
    armed,
    watch: (dir, onChange) => {
      armed.push(dir);
      listeners.set(dir, onChange);
      return { close: () => listeners.delete(dir) };
    },
    fire: (dir) => listeners.get(dir)?.('changed'),
  };
}

function sink(): { emit: EventSink; events: { type: string; payload: unknown }[] } {
  const events: { type: string; payload: unknown }[] = [];
  const emit = ((type: string, payload: unknown) => {
    events.push({ type, payload });
  }) as EventSink;
  return { emit, events };
}

async function installed(): Promise<GuardBundle> {
  fx = guardFixture();
  await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
  return readGuardBundle(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
}

describe('watchIntegrity', () => {
  it('watches the guard folder, mods and bin', async () => {
    const bundle = await installed();
    const fake = fakeWatch();
    watching = watchIntegrity({ watch: fake.watch, paths: fx.paths, bundle, emit: sink().emit });
    expect(fake.armed).toEqual([fx.paths.guardDir, fx.paths.modsDir, fx.paths.binDir]);
  });

  it('reverts an external change within 1 s and emits integrity.changed', async () => {
    const bundle = await installed();
    const fake = fakeWatch();
    const { emit, events } = sink();
    watching = watchIntegrity({ watch: fake.watch, paths: fx.paths, bundle, emit, debounceMs: 10 });
    const file = absPath(fx.paths, REGISTER);
    writeFileSync(file, 'export function register(on) { /* acme-app */ }');
    const started = Date.now();
    fake.fire(fx.paths.guardDir);
    await watching.idle();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(readFileSync(file)).toEqual(bundle.files.get(REGISTER));
    expect(events).toEqual([
      {
        type: 'integrity.changed',
        payload: {
          kind: 'file-changed',
          path: REGISTER,
          expectedSha256: sha256(bundle.files.get(REGISTER) ?? ''),
          actualSha256: sha256('export function register(on) { /* acme-app */ }'),
          reverted: true,
        },
      },
    ]);
  });

  it("the app's own install emits nothing", async () => {
    const bundle = await installed();
    const fake = fakeWatch();
    const { emit, events } = sink();
    watching = watchIntegrity({ watch: fake.watch, paths: fx.paths, bundle, emit, debounceMs: 10 });
    await installGuard(fx.paths, BLOCKS_DIR, fx.buildDir, KEY_PEM, BIN_FILES);
    fake.fire(fx.paths.binDir);
    fake.fire(fx.paths.guardDir);
    await watching.idle();
    expect(events).toEqual([]);
  });

  it('restores a deleted guard folder and watches it again', async () => {
    const bundle = await installed();
    const fake = fakeWatch();
    const { emit, events } = sink();
    watching = watchIntegrity({ watch: fake.watch, paths: fx.paths, bundle, emit, debounceMs: 10 });
    rmSync(fx.paths.guardDir, { recursive: true, force: true });
    fake.fire(fx.paths.modsDir);
    await watching.idle();
    expect(readFileSync(absPath(fx.paths, REGISTER))).toEqual(bundle.files.get(REGISTER));
    expect(events.map((e) => (e.payload as { path: string }).path).sort()).toEqual(
      [...bundle.files.keys()].filter((key) => key.startsWith('mods\\')).sort(),
    );
    expect(fake.armed.filter((dir) => dir === fx.paths.guardDir)).toHaveLength(2);
    expect(fake.armed.filter((dir) => dir === fx.paths.modsDir)).toHaveLength(2);
    expect(fake.armed.filter((dir) => dir === fx.paths.binDir)).toHaveLength(2);
  });
});

describe('watchIntegrity after close', () => {
  it('a close during a check stops the reports and arms no watcher', async () => {
    const bundle = await installed();
    const fake = fakeWatch();
    const events: unknown[] = [];
    const emit = ((_type: string, payload: unknown) => {
      events.push(payload);
      watching?.close();
    }) as EventSink;
    watching = watchIntegrity({ watch: fake.watch, paths: fx.paths, bundle, emit, debounceMs: 10 });
    writeFileSync(absPath(fx.paths, REGISTER), 'changed by acme-app');
    writeFileSync(absPath(fx.paths, 'bin\\hook-helper.js'), 'changed by acme-app');
    const armed = fake.armed.length;
    fake.fire(fx.paths.guardDir);
    await watching.idle();
    expect(events).toHaveLength(1);
    expect(fake.armed).toHaveLength(armed);
  });

  it('a check that throws leaves no unhandled rejection and the next check runs', async () => {
    const bundle = await installed();
    const fake = fakeWatch();
    let calls = 0;
    const emit = (() => {
      calls += 1;
      if (calls === 1) throw new Error('sink failed');
    }) as EventSink;
    watching = watchIntegrity({ watch: fake.watch, paths: fx.paths, bundle, emit, debounceMs: 10 });
    writeFileSync(absPath(fx.paths, REGISTER), 'changed by acme-app');
    fake.fire(fx.paths.guardDir);
    await watching.idle();
    writeFileSync(absPath(fx.paths, REGISTER), 'changed again by acme-app');
    fake.fire(fx.paths.guardDir);
    await watching.idle();
    expect(calls).toBe(2);
  });
});

describe.runIf(process.platform === 'win32')('watchIntegrity with fs.watch', () => {
  it('reverts a change seen by the real watcher', { timeout: 5_000, retry: 1 }, async () => {
    const bundle = await installed();
    const { emit, events } = sink();
    watching = watchIntegrity({ watch: nodeWatch, paths: fx.paths, bundle, emit, debounceMs: 50 });
    const file = join(fx.paths.guardDir, 'hooks', 'register.mjs');
    writeFileSync(file, 'export function register(on) { /* acme-web */ }');
    const until = Date.now() + 4_000;
    while (events.length === 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await watching.idle();
    expect(events[0]).toMatchObject({ type: 'integrity.changed', payload: { path: REGISTER } });
    expect(readFileSync(file)).toEqual(bundle.files.get(REGISTER));
  });
});
