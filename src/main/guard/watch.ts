// Watches the guard folder, its parent mods\ and bin\ while the app runs (spec 2.3). On an
// event it re-hashes; a file whose hash matches the manifest is ignored (the app's own install
// writes the same bytes), any other change is reverted from the bundle and reported as
// integrity.changed. A deleted guard folder is restored and watched again.
import { watch as fsWatch } from 'node:fs';
import { absPath, manifestOf, type GuardBundle, type GuardPaths } from './manifest';
import { extraGuardFiles, hashOnDisk, restoreFromBundle, type EventSink } from './integrity';

export interface Watcher {
  close(): void;
}

export type WatchFn = (dir: string, onChange: (file: string) => void) => Watcher;

export interface WatchDeps {
  watch: WatchFn;
  paths: GuardPaths;
  bundle: GuardBundle;
  emit: EventSink;
  /** Events within this time are checked together. */
  debounceMs?: number;
}

export interface IntegrityWatch {
  close(): void;
  /** Resolves once no check is pending or running (for tests). */
  idle(): Promise<void>;
}

/** The real watcher: fs.watch, recursive, errors swallowed (a gone folder is re-armed later). */
export const nodeWatch: WatchFn = (dir, onChange) => {
  const watcher = fsWatch(dir, { recursive: true }, (_event, file) => {
    onChange(typeof file === 'string' ? file : '');
  });
  watcher.on('error', () => undefined);
  return watcher;
};

const FOLDERS = (paths: GuardPaths): string[] => [paths.guardDir, paths.modsDir, paths.binDir];

export function watchIntegrity(deps: WatchDeps): IntegrityWatch {
  const { paths, bundle, emit } = deps;
  const manifest = manifestOf(bundle);
  const debounceMs = deps.debounceMs ?? 100;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> = Promise.resolve();
  const watchers = new Map<string, Watcher | null>();
  // Read through a function: close() may run while a check awaits.
  const isClosed = (): boolean => closed;

  function arm(dir: string): void {
    if (closed) return;
    watchers.get(dir)?.close();
    try {
      watchers.set(dir, deps.watch(dir, schedule));
    } catch {
      watchers.set(dir, null);
    }
  }

  function schedule(): void {
    if (closed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      running = running.then(check).catch(() => undefined);
    }, debounceMs);
  }

  async function check(): Promise<void> {
    if (closed) return;
    const changed: { key: string; expected: string; actual: string }[] = [];
    for (const [key, expected] of Object.entries(manifest.files)) {
      const actual = await hashOnDisk(absPath(paths, key));
      if (actual !== expected) changed.push({ key, expected, actual: actual ?? '' });
    }
    for (const key of await extraGuardFiles(paths, manifest)) {
      const actual = (await hashOnDisk(absPath(paths, key))) ?? '';
      changed.push({ key, expected: '', actual });
    }
    if (changed.length === 0 || isClosed()) return;
    let reverted = true;
    try {
      await restoreFromBundle(
        paths,
        bundle,
        changed.map((c) => c.key),
      );
    } catch {
      reverted = false;
    }
    for (const c of changed) {
      if (isClosed()) return;
      const now = c.expected === '' ? null : await hashOnDisk(absPath(paths, c.key));
      emit('integrity.changed', {
        kind: 'file-changed',
        path: c.key,
        expectedSha256: c.expected,
        actualSha256: c.actual,
        reverted: reverted && (c.expected === '' || now === c.expected),
      });
    }
    // A folder may have been deleted and created again: watch the new ones.
    for (const dir of FOLDERS(paths)) arm(dir);
  }

  for (const dir of FOLDERS(paths)) arm(dir);

  return {
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      for (const watcher of watchers.values()) watcher?.close();
      watchers.clear();
    },
    idle: async () => {
      while (timer !== null) await new Promise((resolve) => setTimeout(resolve, debounceMs));
      await running;
    },
  };
}
