import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotifyCase } from './rules';
import { createToastService, type NotificationClass } from './toast-service';
import {
  createToastRecordStore,
  type ToastRecordEntry,
  type ToastRecordStore,
} from './toast-record';
import { buildToast, groupIdFor, toastXml } from './toast-xml';

interface Options {
  toastXml: string;
  id: string;
  groupId: string;
}

class FakeNotification {
  static supported = true;
  static throwOnConstruct = false;
  static failOnShow = false;
  static failLater = false;
  static throwOnClose = false;
  static instances: FakeNotification[] = [];
  static isSupported(): boolean {
    return FakeNotification.supported;
  }
  shown = 0;
  closed = 0;
  private failed: ((event: unknown, error: string) => void) | null = null;
  constructor(readonly options: Options) {
    if (FakeNotification.throwOnConstruct) throw new Error('constructor failed');
    FakeNotification.instances.push(this);
  }
  on(_event: 'failed', listener: (event: unknown, error: string) => void): this {
    this.failed = listener;
    return this;
  }
  show(): void {
    this.shown += 1;
    if (FakeNotification.failOnShow) this.failed?.({}, 'XML error');
    // Electron may report a failure after show() has returned.
    if (FakeNotification.failLater) setTimeout(() => this.failed?.({}, 'late XML error'), 100);
  }
  close(): void {
    this.closed += 1;
    if (FakeNotification.throwOnClose) throw new Error('close failed');
  }
}

function memoryStore(initial: ToastRecordEntry[] = []) {
  const state = { entries: initial, saves: 0 };
  const store: ToastRecordStore = {
    load: () => Promise.resolve(state.entries),
    save: (entries) => {
      state.entries = [...entries];
      state.saves += 1;
      return Promise.resolve();
    },
  };
  return { store, state };
}

function notifyCase(overrides: Partial<NotifyCase> = {}): NotifyCase {
  return { id: 'c-1', kind: 'permission', projectId: 'acme-app', live: true, ...overrides };
}

function setup(
  options: {
    entries?: ToastRecordEntry[];
    windows?: { focused: boolean }[];
    env?: Record<string, string>;
  } = {},
) {
  const logs: string[] = [];
  const { store, state } = memoryStore(options.entries);
  const service = createToastService({
    Notification: FakeNotification,
    store,
    windows: () => options.windows ?? [],
    enabled: (kind) => kind !== 'auto-block' && kind !== 'auto-paused',
    urgentForDanger: false,
    log: (message) => logs.push(message),
    // Not the test process's own env: the check runs with ORCHTOPUS_BACKGROUND_WINDOW=1.
    env: options.env ?? {},
  });
  return { service, logs, state };
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

// Electron's real class must fit the narrow class the service takes (index.ts passes it).
const electronFits: typeof import('electron').Notification extends NotificationClass
  ? true
  : never = true;

beforeEach(() => {
  vi.useFakeTimers();
  FakeNotification.supported = true;
  FakeNotification.throwOnConstruct = false;
  FakeNotification.failOnShow = false;
  FakeNotification.failLater = false;
  FakeNotification.throwOnClose = false;
  FakeNotification.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createToastService', () => {
  it('accepts the Electron Notification class', () => {
    expect(electronFits).toBe(true);
  });

  it('shows nothing with ORCHTOPUS_BACKGROUND_WINDOW=1, not even the start hygiene', async () => {
    const entries = [
      { caseId: 'c-old', kind: 'permission' as const, groupId: groupIdFor('acme-app') },
    ];
    const { service, logs } = setup({ entries, env: { ORCHTOPUS_BACKGROUND_WINDOW: '1' } });
    service.onCaseOpened(notifyCase());
    const hygiene = service.hygiene(() => true);
    await vi.advanceTimersByTimeAsync(600);
    await hygiene;
    expect(FakeNotification.instances).toHaveLength(0);
    expect(logs).toEqual(['Background window mode: no toasts.']);
  });

  it('shows one toast with the XML, the case id and the opaque group id', async () => {
    const { service, state } = setup();
    service.onCaseOpened(notifyCase());
    await flush();
    expect(FakeNotification.instances).toHaveLength(1);
    const [toast] = FakeNotification.instances;
    expect(toast?.shown).toBe(1);
    expect(toast?.options).toEqual(buildToast(notifyCase(), { urgentForDanger: false }));
    expect(state.entries).toEqual([
      { caseId: 'c-1', kind: 'permission', groupId: groupIdFor('acme-app') },
    ]);
  });

  it('replaces the toast of the same case id and keeps one record entry', async () => {
    const { service, state } = setup();
    service.onCaseOpened(notifyCase());
    service.onCaseOpened(notifyCase({ kind: 'danger' }));
    await flush();
    expect(FakeNotification.instances).toHaveLength(2);
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]?.kind).toBe('danger');
    // The old instance is not closed: closing it could remove the new toast with the same tag.
    expect(FakeNotification.instances[0]?.closed).toBe(0);
    service.onCaseFinal('c-1');
    expect(FakeNotification.instances[1]?.closed).toBe(1);
    expect(FakeNotification.instances[0]?.closed).toBe(0);
  });

  it('closes the toast and drops the record entry when the case is final', async () => {
    const { service, state } = setup();
    service.onCaseOpened(notifyCase());
    service.onCaseOpened(notifyCase({ id: 'c-2' }));
    await flush();
    service.onCaseFinal('c-1');
    await flush();
    expect(FakeNotification.instances[0]?.closed).toBe(1);
    expect(FakeNotification.instances[1]?.closed).toBe(0);
    expect(state.entries.map((entry) => entry.caseId)).toEqual(['c-2']);
  });

  it('closes the toast of a parked danger case when it is decided', async () => {
    const { service, state } = setup();
    service.onCaseOpened(notifyCase({ id: 'c-9', kind: 'danger' }));
    await flush();
    service.onCaseFinal('c-9');
    await flush();
    expect(FakeNotification.instances[0]?.closed).toBe(1);
    expect(state.entries).toEqual([]);
  });

  it('shows no toast for a case that is not live, or while a window has focus', async () => {
    const { service } = setup();
    service.onCaseOpened(notifyCase({ live: false }));
    await flush();
    expect(FakeNotification.instances).toHaveLength(0);
    const focused = setup({ windows: [{ focused: true }] });
    focused.service.onCaseOpened(notifyCase());
    await flush();
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('shows no toast for an id outside the safe pattern', async () => {
    const { service } = setup();
    service.onCaseOpened(notifyCase({ id: 'a"b' }));
    await flush();
    expect(FakeNotification.instances).toHaveLength(0);
  });

  describe('hygiene', () => {
    const entry = (caseId: string): ToastRecordEntry => ({
      caseId,
      kind: 'permission',
      groupId: groupIdFor('acme-app'),
    });

    it('shows then closes after 500 ms the toasts of final cases and keeps those of open cases', async () => {
      const { service, state } = setup({ entries: [entry('c-old'), entry('c-open')] });
      const done = service.hygiene((caseId) => caseId === 'c-old');
      await flush();
      expect(FakeNotification.instances).toHaveLength(1);
      const [flash] = FakeNotification.instances;
      expect(flash?.options.id).toBe('c-old');
      expect(flash?.options.toastXml).toBe(toastXml('permission', 'c-old', false));
      expect(flash?.shown).toBe(1);
      expect(flash?.closed).toBe(0);
      await vi.advanceTimersByTimeAsync(499);
      expect(flash?.closed).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(flash?.closed).toBe(1);
      expect(state.entries.map((e) => e.caseId)).toEqual(['c-open']);
    });

    it('does nothing after a reset or when notifications are unsupported', async () => {
      const reset = setup({ entries: [entry('c-old')] });
      reset.service.markReset();
      const done = reset.service.hygiene(() => true);
      await vi.advanceTimersByTimeAsync(600);
      await done;
      expect(FakeNotification.instances).toHaveLength(0);

      FakeNotification.supported = false;
      const unsupported = setup({ entries: [entry('c-old')] });
      const second = unsupported.service.hygiene(() => true);
      await vi.advanceTimersByTimeAsync(600);
      await second;
      expect(FakeNotification.instances).toHaveLength(0);
    });

    it('closes by show-then-close when a case of the earlier run turns final', async () => {
      const { service, state } = setup({ entries: [entry('c-old')] });
      service.onCaseFinal('c-old');
      await vi.advanceTimersByTimeAsync(600);
      expect(FakeNotification.instances).toHaveLength(1);
      expect(FakeNotification.instances[0]?.shown).toBe(1);
      expect(FakeNotification.instances[0]?.closed).toBe(1);
      expect(state.entries).toEqual([]);
    });
  });

  describe('failures never throw and log once', () => {
    it('for unsupported notifications', async () => {
      FakeNotification.supported = false;
      const { service, logs } = setup();
      for (let i = 0; i < 5; i++) {
        expect(() => {
          service.onCaseOpened(notifyCase({ id: `c-${String(i)}` }));
        }).not.toThrow();
      }
      await flush();
      expect(logs).toHaveLength(1);
      expect(FakeNotification.instances).toHaveLength(0);
    });

    it('for a constructor that throws', async () => {
      FakeNotification.throwOnConstruct = true;
      const { service, logs } = setup();
      for (let i = 0; i < 5; i++) {
        expect(() => {
          service.onCaseOpened(notifyCase({ id: `c-${String(i)}` }));
        }).not.toThrow();
      }
      await flush();
      expect(logs).toHaveLength(1);
    });

    it('for a failed event', async () => {
      FakeNotification.failOnShow = true;
      const { service, logs } = setup();
      for (let i = 0; i < 5; i++) {
        expect(() => {
          service.onCaseOpened(notifyCase({ id: `c-${String(i)}` }));
        }).not.toThrow();
      }
      await flush();
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain('acme-app');
    });

    it('for a failed event that arrives after show() returned, and drops the record entry', async () => {
      FakeNotification.failLater = true;
      const { service, logs, state } = setup();
      service.onCaseOpened(notifyCase());
      await flush();
      expect(state.entries).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(logs).toHaveLength(1);
      expect(state.entries).toEqual([]);
      // Nothing is left to close, and nothing is shown again for the case.
      service.onCaseFinal('c-1');
      await vi.advanceTimersByTimeAsync(600);
      expect(FakeNotification.instances).toHaveLength(1);
      expect(FakeNotification.instances[0]?.closed).toBe(0);
    });

    it('for a close that throws, and still drops and saves the record entry', async () => {
      FakeNotification.throwOnClose = true;
      const { service, logs, state } = setup();
      service.onCaseOpened(notifyCase());
      await flush();
      expect(() => {
        service.onCaseFinal('c-1');
      }).not.toThrow();
      await flush();
      expect(logs).toHaveLength(1);
      expect(state.entries).toEqual([]);
    });

    it('for a record that is final after a restart but cannot be flashed', async () => {
      FakeNotification.throwOnConstruct = true;
      const { service, logs } = setup({
        entries: [{ caseId: 'c-old', kind: 'permission', groupId: groupIdFor('acme-app') }],
      });
      service.onCaseFinal('c-old');
      await vi.advanceTimersByTimeAsync(600);
      expect(logs).toHaveLength(1);
    });

    it('for a record file that cannot be saved', async () => {
      const logs: string[] = [];
      const service = createToastService({
        Notification: FakeNotification,
        store: {
          load: () => Promise.resolve([]),
          save: () => Promise.reject(new Error('disk full')),
        },
        windows: () => [],
        enabled: () => true,
        urgentForDanger: false,
        log: (message) => logs.push(message),
        env: {},
      });
      for (let i = 0; i < 5; i++) service.onCaseOpened(notifyCase({ id: `c-${String(i)}` }));
      await flush();
      expect(logs).toHaveLength(1);
      expect(FakeNotification.instances).toHaveLength(5);
    });
  });

  describe('reset', () => {
    it('shows no toast after markReset and throws nothing', async () => {
      const { service } = setup();
      service.markReset();
      expect(() => {
        service.onCaseOpened(notifyCase());
        service.onCaseFinal('c-1');
        service.closeAll();
      }).not.toThrow();
      await flush();
      expect(FakeNotification.instances).toHaveLength(0);
    });

    it('closeAll closes every toast of this run', async () => {
      const { service, state } = setup();
      service.onCaseOpened(notifyCase());
      service.onCaseOpened(notifyCase({ id: 'c-2' }));
      await flush();
      service.closeAll();
      await flush();
      expect(FakeNotification.instances.map((toast) => toast.closed)).toEqual([1, 1]);
      expect(state.entries).toEqual([]);
    });
  });
});

describe('createToastRecordStore', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'toast-record-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips the entries and holds no project name', async () => {
    const store = createToastRecordStore(join(dir, 'state', 'toasts.json'));
    const entries: ToastRecordEntry[] = [
      { caseId: 'c-1', kind: 'danger', groupId: groupIdFor('acme-app') },
    ];
    await store.save(entries);
    expect(await store.load()).toEqual(entries);
    expect(readFileSync(join(dir, 'state', 'toasts.json'), 'utf8')).not.toContain('acme');
  });

  it('reads a missing, damaged or hostile file as empty or keeps only well-formed entries', async () => {
    const file = join(dir, 'toasts.json');
    const store = createToastRecordStore(file);
    expect(await store.load()).toEqual([]);
    writeFileSync(file, '{ not json');
    expect(await store.load()).toEqual([]);
    const good = { caseId: 'c-1', kind: 'stalled', groupId: '0123456789abcdef' };
    writeFileSync(
      file,
      JSON.stringify({
        entries: [
          good,
          { caseId: 'a"><actions/>', kind: 'stalled', groupId: '0123456789abcdef' },
          { caseId: 'c-2', kind: 'nope', groupId: '0123456789abcdef' },
          { caseId: 'c-3', kind: 'stalled', groupId: 'acme-app' },
          null,
          5,
        ],
      }),
    );
    expect(await store.load()).toEqual([good]);
  });
});
