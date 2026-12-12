// The M2 startup order (spec 5.1, 5.2, 9; plan Task 20c): the real startup on the fake CLI, with
// every part passed through a recording mock, so the test sees the order the parts run in.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hookTokenFile, resolveDataPaths, DATA_DIR_ENV, STATE_DIR_ENV } from '../data-folder';
import { sleep, waitFor } from '../adapter/testing';
import { openLogFile } from '../log-file';
import type { Store } from '../store/event-log';
import { makeTempDir } from '../store/testing';
import type { NotificationClass, ToastLike } from '../notify/toast-service';
import { buildAppAssets, createAppRig, fakeAclTools, type AppAssets, type AppRig } from './testing';

const record = vi.hoisted(() => ({ order: [] as string[], readyAt: new Map<string, boolean>() }));
const readyFlag = vi.hoisted(() => ({ ready: (): boolean => false }));
/** How often each part of the case tick ran. */
const ticks = vi.hoisted(() => ({ sweep: 0, signals: 0, stall: 0, chains: 0 }));

function note(name: string): void {
  record.order.push(name);
  record.readyAt.set(name, readyFlag.ready());
}

vi.mock('../api/secret-folder', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api/secret-folder')>();
  return {
    ...real,
    prepareSecretFolder: (...args: Parameters<typeof real.prepareSecretFolder>) => {
      note('prepareSecretFolder');
      return real.prepareSecretFolder(...args);
    },
  };
});
vi.mock('../store/event-log', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store/event-log')>();
  return {
    ...real,
    openStore: (...args: Parameters<typeof real.openStore>) => {
      note(args[1]?.backupDir === undefined ? 'openStore' : 'openStore+backup');
      return real.openStore(...args);
    },
  };
});
vi.mock('../cases/decision-keys', async (importOriginal) => {
  const real = await importOriginal<typeof import('../cases/decision-keys')>();
  return {
    ...real,
    createDecisionKeys: (...args: Parameters<typeof real.createDecisionKeys>) => {
      note('decisionKeys');
      return real.createDecisionKeys(...args);
    },
  };
});
vi.mock('../guard/install', async (importOriginal) => {
  const real = await importOriginal<typeof import('../guard/install')>();
  return {
    ...real,
    writeBundle: (...args: Parameters<typeof real.writeBundle>) => {
      // Called with every key once at app start (installGuard); a restore names its keys.
      if (args[2] === undefined) note('installGuard');
      return real.writeBundle(...args);
    },
  };
});
vi.mock('../api/hook-tokens', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api/hook-tokens')>();
  return {
    ...real,
    createHookTokens: (...args: Parameters<typeof real.createHookTokens>) => {
      const tokens = real.createHookTokens(...args);
      return {
        ...tokens,
        load: (ids: readonly string[]) => {
          note('hookTokens.load');
          return tokens.load(ids);
        },
        rewriteAll: (ids: readonly string[]) => {
          note('hookTokens.rewriteAll');
          return tokens.rewriteAll(ids);
        },
      };
    },
  };
});
vi.mock('../spool/import', async (importOriginal) => {
  const real = await importOriginal<typeof import('../spool/import')>();
  return {
    ...real,
    importSpool: (...args: Parameters<typeof real.importSpool>) => {
      note('importSpool');
      return real.importSpool(...args);
    },
  };
});
vi.mock('../spool/parked', async (importOriginal) => {
  const real = await importOriginal<typeof import('../spool/parked')>();
  return {
    ...real,
    importParkedDir: (...args: Parameters<typeof real.importParkedDir>) => {
      note('importParked');
      return real.importParkedDir(...args);
    },
  };
});
vi.mock('../base-setup/settings', async (importOriginal) => {
  const real = await importOriginal<typeof import('../base-setup/settings')>();
  return {
    ...real,
    writeSessionFiles: (...args: Parameters<typeof real.writeSessionFiles>) => {
      note('rebuild');
      return real.writeSessionFiles(...args);
    },
  };
});
vi.mock('../cases/case-service', async (importOriginal) => {
  const real = await importOriginal<typeof import('../cases/case-service')>();
  return {
    ...real,
    createCaseService: (...args: Parameters<typeof real.createCaseService>) => {
      const service = real.createCaseService(...args);
      readyFlag.ready = args[0].ready;
      return {
        ...service,
        reopenAfterRestart: () => {
          note('reopenAfterRestart');
          service.reopenAfterRestart();
        },
        sweep: () => {
          ticks.sweep += 1;
          service.sweep();
        },
      };
    },
  };
});
vi.mock('../cases/signals', async (importOriginal) => {
  const real = await importOriginal<typeof import('../cases/signals')>();
  return {
    ...real,
    createCaseSignals: (...args: Parameters<typeof real.createCaseSignals>) => {
      const signals = real.createCaseSignals(...args);
      return {
        ...signals,
        tick: () => {
          ticks.signals += 1;
          signals.tick();
        },
      };
    },
  };
});
vi.mock('../sessions/stall-tracker', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sessions/stall-tracker')>();
  return {
    ...real,
    createStallTracker: (...args: Parameters<typeof real.createStallTracker>) => {
      const stall = real.createStallTracker(...args);
      return {
        ...stall,
        tick: () => {
          ticks.stall += 1;
          stall.tick();
        },
      };
    },
  };
});
vi.mock('../sessions/chain-watch', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sessions/chain-watch')>();
  return {
    ...real,
    createChainWatch: (...args: Parameters<typeof real.createChainWatch>) => {
      const chains = real.createChainWatch(...args);
      return {
        ...chains,
        check: () => {
          ticks.chains += 1;
          return chains.check();
        },
      };
    },
  };
});
vi.mock('../store/backup', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store/backup')>();
  return {
    ...real,
    deleteScrubBackup: (...args: Parameters<typeof real.deleteScrubBackup>) => {
      note('deleteScrubBackup');
      return real.deleteScrubBackup(...args);
    },
  };
});
vi.mock('../notify/toast-service', async (importOriginal) => {
  const real = await importOriginal<typeof import('../notify/toast-service')>();
  return {
    ...real,
    createToastService: (...args: Parameters<typeof real.createToastService>) => {
      const service = real.createToastService(...args);
      return {
        ...service,
        hygiene: (isFinal: (caseId: string) => boolean) => {
          note('hygiene');
          return service.hygiene(isFinal);
        },
      };
    },
  };
});
vi.mock('../guard/watch', async (importOriginal) => {
  const real = await importOriginal<typeof import('../guard/watch')>();
  return {
    ...real,
    watchIntegrity: (...args: Parameters<typeof real.watchIntegrity>) => {
      note('watchIntegrity');
      return real.watchIntegrity(...args);
    },
  };
});

/** A Notification class that never shows anything. */
class SilentToast implements ToastLike {
  show(): void {
    // Nothing on screen.
  }
  close(): void {
    // Nothing to close.
  }
  on(): this {
    return this;
  }
  static isSupported(): boolean {
    return true;
  }
}
const Silent: NotificationClass = SilentToast;

let assets: AppAssets;
let rig: AppRig;

beforeAll(async () => {
  assets = await buildAppAssets();
}, 120_000);

afterAll(() => {
  assets.dir.remove();
});

beforeEach(async () => {
  record.order.length = 0;
  record.readyAt.clear();
  readyFlag.ready = () => false;
  rig = await createAppRig(assets);
});

afterEach(async () => {
  await rig.close();
});

const clock = (): string => new Date().toISOString();

/** A session of an earlier run, so the rebuild has files to write. */
function seedSession(store: Store, projectId: string, id: string): void {
  store.append({
    id: `seed-${id}-created`,
    type: 'session.created',
    at: clock(),
    projectId,
    sessionId: id,
    payload: {
      task: id,
      branch: `orch/${id}`,
      worktreePath: join(rig.repo.root, '.claude', 'worktrees', id),
      mode: 'auto',
      model: null,
      effort: null,
    },
  });
  store.append({
    id: `seed-${id}-started`,
    type: 'session.started',
    at: clock(),
    projectId,
    sessionId: id,
    payload: { claudeSessionId: 'c0ffee00-0000-4000-8000-0000000000a1', shortId: 'c0ffee00' },
  });
}

/** Starts the app once, adds the project and one stored session, and quits. */
async function seedRun(): Promise<void> {
  const app = await rig.start();
  seedSession(app.store, await rig.addProject(app), 's1');
  await app.close();
}

/** The first entry of each name, in order (the poller and the tick may repeat). */
function firstOf(order: readonly string[]): string[] {
  return order.filter((name, i) => order.indexOf(name) === i || name.startsWith('import'));
}

describe('startup order', { timeout: 120_000 }, () => {
  it('runs prepareSecretFolder first, then store, keys, guard, tokens, imports, rebuild, poll, last import, ready, then the after-ready parts', async () => {
    await seedRun();
    record.order.length = 0;
    record.readyAt.clear();
    let polled = false;
    const app = await rig.start({
      notifications: { Notification: Silent, windows: () => [] },
      onStep: (step) => {
        if (step === 'poll' && !polled) {
          polled = true;
          note('poll');
        }
        if (step === 'ready') note('ready');
      },
    });
    await app.afterReady;
    expect(firstOf(record.order)).toEqual([
      'prepareSecretFolder',
      'openStore+backup',
      'decisionKeys',
      'installGuard',
      'hookTokens.load',
      'importSpool',
      'importParked',
      'rebuild',
      'poll',
      'importSpool',
      'importParked',
      'ready',
      'reopenAfterRestart',
      'deleteScrubBackup',
      'hygiene',
      'watchIntegrity',
    ]);
    // REJOIN_S counts from ready: reopenAfterRestart runs once the app is ready.
    expect(record.readyAt.get('reopenAfterRestart')).toBe(true);
    expect(record.readyAt.get('importParked')).toBe(false);
  });

  it('a recreated secret folder rewrites every hook token', async () => {
    await seedRun();
    // A second run issues the token of s1 (seeded after the first run loaded the tokens).
    await (await rig.start()).close();
    const file = hookTokenFile(rig.paths, 's1');
    const before = readFileSync(file, 'utf8');
    writeFileSync(join(rig.paths.secretDir, 'planted'), 'x');
    record.order.length = 0;
    const acl = fakeAclTools({ wide: true });
    await rig.start({ aclTools: acl });
    expect(acl.calls).toContain('remove');
    expect(existsSync(join(rig.paths.secretDir, 'planted'))).toBe(false);
    expect(record.order).toContain('hookTokens.rewriteAll');
    expect(record.order).not.toContain('hookTokens.load');
    const after = readFileSync(file, 'utf8');
    expect(after).not.toBe(before);
    expect(after).toMatch(/\S/);
  });

  it('after ready the case tick runs the case sweep, the signal and stall clocks and the chain check', async () => {
    const app = await rig.start({ caseTickMs: 20 });
    await app.afterReady;
    const before = { ...ticks };
    await waitFor(
      () =>
        ticks.sweep - before.sweep >= 2 &&
        ticks.signals - before.signals >= 2 &&
        ticks.stall - before.stall >= 2 &&
        ticks.chains - before.chains >= 2,
    );
    await app.close();
    const closed = { ...ticks };
    await sleep(100);
    // The tick ends with the app.
    expect(ticks).toEqual(closed);
  });

  it('the legacy api-token file is deleted', async () => {
    writeFileSync(rig.paths.tokenFile, 'old');
    await rig.start();
    expect(existsSync(rig.paths.tokenFile)).toBe(false);
  });

  it('the log file opens in logsDir', () => {
    const data = makeTempDir();
    const state = makeTempDir();
    try {
      const paths = resolveDataPaths({
        env: { [DATA_DIR_ENV]: data.dir, [STATE_DIR_ENV]: state.dir },
        appData: data.dir,
      });
      expect(paths.logsDir.startsWith(state.dir)).toBe(true);
      const log = openLogFile(paths.logsDir, { now: () => new Date(), secrets: () => [] });
      log.log('started');
      log.close();
      expect(readdirSync(paths.logsDir)).toContain('main.log');
      expect(existsSync(join(data.dir, 'logs'))).toBe(false);
    } finally {
      data.remove();
      state.remove();
    }
  });
});
