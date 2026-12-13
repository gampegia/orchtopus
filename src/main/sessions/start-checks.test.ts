// The start checks without a process: the refusal texts, and the notices for mods the chain check
// turned off (spec 2.3, 2.4; the texts are lead decisions of Task 20c and its fix round 1).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionView } from '../../shared/api-types';
import { ORGANISATION_NOTICE } from '../base-setup/fallback-c';
import deciding from '../base-setup/fixtures/validate-deciding.json';
import { resolveDataPaths, type DataPaths } from '../data-folder';
import type { GuardBundle } from '../guard/manifest';
import { makeTempDir, type TempDir } from '../store/testing';
import {
  createStartChecks,
  FORCED_LIST_DAMAGED_TEXT,
  GUARD_CHANGED_MESSAGE,
  GUARD_MISSING_MESSAGE,
  MODS_UNREADABLE_MESSAGE,
  type StartChecksDeps,
} from './start-checks';

const guard = vi.hoisted(() => ({ fail: false }));

vi.mock('../guard/integrity', async (importOriginal) => {
  const real = await importOriginal<typeof import('../guard/integrity')>();
  return {
    ...real,
    prepareGuardForStart: () =>
      guard.fail
        ? Promise.reject(new real.GuardIntegrityError(['bin\\orchtopus-hook.cmd']))
        : Promise.resolve(),
  };
});

const PROBE = 'acme-probe@acme-market';
const PROJECT_MOD = 'acme-lint@acme-market';

let temp: TempDir;
let paths: DataPaths;

beforeEach(() => {
  guard.fail = false;
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
});

afterEach(() => {
  temp.remove();
});

function checks(
  options: {
    list?: unknown[] | null;
    forced?: string[];
    damaged?: boolean;
    managed?: boolean;
    overrides?: Partial<StartChecksDeps>;
  } = {},
) {
  const list = options.list === undefined ? [] : options.list;
  return createStartChecks({
    paths,
    bundle: () => ({}) as GuardBundle,
    emit: () => undefined,
    claude: (args) => {
      if (args[0] === 'auth') {
        return Promise.resolve(JSON.stringify({ subscriptionType: 'pro', planTier: 'pro' }));
      }
      if (args[1] === 'list') {
        return list === null
          ? Promise.reject(new Error('claude plugin failed'))
          : Promise.resolve(JSON.stringify(list));
      }
      return Promise.resolve(JSON.stringify(deciding));
    },
    managedPolicy: () =>
      Promise.resolve({ managedSettings: options.managed ?? false, managedMcp: false }),
    detector: { loadRules: () => Promise.reject(new Error('not used')) },
    rules: { listForProject: () => [] },
    chains: {
      forcedOff: () => new Set(options.forced ?? []),
      damaged: () => options.damaged ?? false,
      reset: () => undefined,
    },
    setModsNotice: () => undefined,
    onResumed: () => undefined,
    ...options.overrides,
  });
}

/** Checks whose plugin list depends on the folder it runs in (null: that list fails). */
function checksByFolder(lists: Record<string, unknown[] | null>) {
  return checks({
    overrides: {
      claude: (args, cwd) => {
        if (args[0] === 'auth') return Promise.resolve('{}');
        if (args[1] === 'list') {
          const list = lists[cwd];
          return list === null || list === undefined
            ? Promise.reject(new Error('claude plugin failed'))
            : Promise.resolve(JSON.stringify(list));
        }
        return Promise.resolve(JSON.stringify(deciding));
      },
    },
  });
}

function mod(id: string, scope: string) {
  return { id, scope, enabled: true, installPath: `C:\\mods\\${id}` };
}

async function notice(options: Parameters<typeof checks>[0]): Promise<SessionView['modsNotice']> {
  return (await checks(options).prepareMods({ sessionId: 's1', cwds: [temp.dir] })).notice;
}

describe('start checks', () => {
  it('a failed guard install refuses with its text', async () => {
    const c = checks({ overrides: { bundle: () => null } });
    await expect(c.prepareMods({ sessionId: 's1', cwds: [temp.dir] })).rejects.toThrow(
      'The Orchtopus guard could not be installed when Orchtopus started, so sessions cannot start safely. Restart Orchtopus.',
    );
    expect(GUARD_MISSING_MESSAGE).toBe(
      'The Orchtopus guard could not be installed when Orchtopus started, so sessions cannot start safely. Restart Orchtopus.',
    );
  });

  it('a guard that cannot be restored refuses with its text', async () => {
    guard.fail = true;
    await expect(checks().prepareMods({ sessionId: 's1', cwds: [temp.dir] })).rejects.toThrow(
      'The Orchtopus guard files were changed and could not be restored, so the session cannot start safely. Restart Orchtopus.',
    );
    expect(GUARD_CHANGED_MESSAGE).toContain('could not be restored');
  });

  it('an unreadable plugin list refuses the start with its text', async () => {
    await expect(
      checks({ list: null }).prepareMods({ sessionId: 's1', cwds: [temp.dir] }),
    ).rejects.toThrow(
      'Orchtopus could not read your Claude Code mods (claude plugin list), so it cannot check that its guard runs first. Try again; if this keeps happening, check that claude plugin list --json works.',
    );
    expect(MODS_UNREADABLE_MESSAGE).toMatch(/^Orchtopus could not read your Claude Code mods/);
  });

  it('a mod the chain check caught is off, named in an info notice with its own count', async () => {
    const c = checks({ list: [mod(PROBE, 'user')], forced: [PROBE] });
    const mods = await c.prepareMods({ sessionId: 's1', cwds: [temp.dir] });
    expect(mods.disabledPluginIds).toEqual([PROBE]);
    expect(mods.allowedMods).toEqual([]);
    expect(mods.notice).toEqual({
      chip: '1 mod off',
      text: 'acme-probe@acme-market ran ahead of the Orchtopus guard in an earlier session, so it is off in this session.',
      severity: 'info',
    });
  });

  it('a caught mod that is not installed any more is still off but not named', async () => {
    const mods = await checks({ list: [], forced: [PROBE] }).prepareMods({
      sessionId: 's1',
      cwds: [temp.dir],
    });
    expect(mods.disabledPluginIds).toEqual([PROBE]);
    expect(mods.notice).toBeNull();
  });

  it('a red whole-session notice stays as it is when a caught mod is off anyway', async () => {
    expect(await notice({ list: [mod(PROBE, 'user')], forced: [PROBE], managed: true })).toEqual({
      chip: '1 mod off',
      text: ORGANISATION_NOTICE,
      severity: 'red',
    });
  });

  it('a damaged saved list turns every deciding mod off and says so', async () => {
    const mods = await checks({ list: [mod(PROBE, 'user')], damaged: true }).prepareMods({
      sessionId: 's1',
      cwds: [temp.dir],
    });
    expect(mods.disabledPluginIds).toEqual([PROBE]);
    expect(mods.allowedMods).toEqual([]);
    expect(mods.notice).toEqual({
      chip: '1 mod off',
      text: FORCED_LIST_DAMAGED_TEXT,
      severity: 'info',
    });
    expect(FORCED_LIST_DAMAGED_TEXT).toBe(
      'Orchtopus could not read its list of mods that ran ahead of its guard, so every mod that decides on commands is off in this session. Delete mods-ahead-of-guard.json.bad in the Orchtopus state folder to turn them back on.',
    );
  });
  it('a deciding mod listed only in the second folder (the worktree) is off', async () => {
    const mods = await checksByFolder({
      'C:\\repo': [],
      'C:\\repo\\.claude\\worktrees\\upload-fix': [mod(PROJECT_MOD, 'project')],
    }).prepareMods({
      sessionId: 's1',
      cwds: ['C:\\repo', 'C:\\repo\\.claude\\worktrees\\upload-fix'],
    });
    expect(mods.disabledPluginIds).toEqual([PROJECT_MOD]);
    expect(mods.notice?.chip).toBe('1 mod off');
  });

  it('a user mod that the second folder lists at project scope is not trusted', async () => {
    const mods = await checksByFolder({
      a: [mod(PROBE, 'user')],
      b: [mod(PROBE, 'project')],
    }).prepareMods({ sessionId: 's1', cwds: ['a', 'b'] });
    expect(mods.disabledPluginIds).toEqual([PROBE]);
    expect(mods.allowedMods).toEqual([]);
  });

  it('a second list that cannot be read refuses with the unreadable text', async () => {
    await expect(
      checksByFolder({ a: [], b: null }).prepareMods({ sessionId: 's1', cwds: ['a', 'b'] }),
    ).rejects.toThrow(MODS_UNREADABLE_MESSAGE);
  });

  it('a damaged list on a whole-session plan adds its text to the red notice', async () => {
    expect(await notice({ list: [mod(PROBE, 'user')], damaged: true, managed: true })).toEqual({
      chip: '1 mod off',
      text: `${ORGANISATION_NOTICE} ${FORCED_LIST_DAMAGED_TEXT}`,
      severity: 'red',
    });
  });
});

describe('start checks: fewer and parallel claude calls (F1)', () => {
  const ROOT = 'C:\\acme-app';
  const WORKTREE = 'C:\\acme-app\\.claude\\worktrees\\upload-fix';

  /** Checks that record every claude call and answer per folder, with optional delays. */
  function recording(
    lists: Record<string, unknown[] | null>,
    options: { listDelay?: Record<string, number>; validateDelay?: number } = {},
  ) {
    const calls: { args: readonly string[]; cwd: string }[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const c = checks({
      overrides: {
        claude: async (args, cwd) => {
          calls.push({ args, cwd });
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (args[0] === 'auth') return '{"subscriptionType":"pro","planTier":"pro"}';
            if (args[1] === 'list') {
              await wait(options.listDelay?.[cwd] ?? 0);
              const list = lists[cwd];
              if (list === null || list === undefined) throw new Error(`list failed in ${cwd}`);
              return JSON.stringify(list);
            }
            await wait(options.validateDelay ?? 0);
            return JSON.stringify(deciding);
          } finally {
            inFlight -= 1;
          }
        },
      },
    });
    return { c, calls, max: () => maxInFlight };
  }

  it('a second pass with the earlier scan lists and validates only the new folder', async () => {
    const r = recording({
      [ROOT]: [mod(PROBE, 'user')],
      [WORKTREE]: [mod(PROJECT_MOD, 'project')],
    });
    const first = await r.c.prepareMods({ sessionId: 's1', cwds: [ROOT] });
    const before = r.calls.length;
    const second = await r.c.prepareMods({
      sessionId: 's1',
      cwds: [ROOT, WORKTREE],
      earlier: first.scan,
    });
    const again = r.calls.slice(before);
    expect(again.every((call) => call.cwd === WORKTREE)).toBe(true);
    expect(again.some((call) => call.args[0] === 'auth')).toBe(false);
    expect(again.filter((call) => call.args[1] === 'list')).toHaveLength(1);
    // The root's user mod is still planned (allowed), the worktree's project mod is off.
    expect(second.allowedMods.map((m) => m.id)).toEqual([PROBE]);
    expect(second.disabledPluginIds).toEqual([PROJECT_MOD]);
    expect(second.scan.loginText).toBe(first.scan.loginText);
  });

  it('the merge with an earlier scan stays fail closed', async () => {
    const r = recording({ [ROOT]: [mod(PROBE, 'user')], [WORKTREE]: [mod(PROBE, 'project')] });
    const first = await r.c.prepareMods({ sessionId: 's1', cwds: [ROOT] });
    const second = await r.c.prepareMods({
      sessionId: 's1',
      cwds: [ROOT, WORKTREE],
      earlier: first.scan,
    });
    expect(second.disabledPluginIds).toEqual([PROBE]);
    expect(second.allowedMods).toEqual([]);
  });

  it('a slow first list gives the same result and order as one after the other', async () => {
    const lists = {
      [ROOT]: [mod('acme-a@acme-market', 'project'), mod('acme-b@acme-market', 'project')],
      [WORKTREE]: [mod('acme-c@acme-market', 'project'), mod('acme-a@acme-market', 'project')],
    };
    const slow = recording(lists, { listDelay: { [ROOT]: 80, [WORKTREE]: 0 } });
    const fast = recording(lists);
    const a = await slow.c.prepareMods({ sessionId: 's1', cwds: [ROOT, WORKTREE] });
    const b = await fast.c.prepareMods({ sessionId: 's1', cwds: [ROOT, WORKTREE] });
    expect(a.disabledPluginIds).toEqual([
      'acme-a@acme-market',
      'acme-b@acme-market',
      'acme-c@acme-market',
    ]);
    expect(a.disabledPluginIds).toEqual(b.disabledPluginIds);
    expect(a.notice).toEqual(b.notice);
  });

  it('never more than 4 claude calls run at once, and they do run side by side', async () => {
    const many = Array.from({ length: 10 }, (_, i) => mod(`acme-${String(i)}@acme-market`, 'user'));
    const r = recording({ [ROOT]: many, [WORKTREE]: many }, { validateDelay: 20 });
    await r.c.prepareMods({ sessionId: 's1', cwds: [ROOT, WORKTREE] });
    expect(r.max()).toBeLessThanOrEqual(4);
    expect(r.max()).toBeGreaterThan(1);
  });

  it('a refusal names the first folder that failed, not the first to fail', async () => {
    const r = recording({ [ROOT]: null, [WORKTREE]: null }, { listDelay: { [ROOT]: 80 } });
    const error = await r.c
      .prepareMods({ sessionId: 's1', cwds: [ROOT, WORKTREE] })
      .then(() => null)
      .catch((e: unknown) => e as Error);
    expect(error?.message).toBe(MODS_UNREADABLE_MESSAGE);
    expect((error?.cause as Error).message).toBe(`list failed in ${ROOT}`);
  });

  it('with a validate cache, the version is read once per pass and passed to each validate', async () => {
    const versions: (string | null)[] = [];
    let reads = 0;
    const c = checks({
      list: [mod(PROBE, 'user'), mod(PROJECT_MOD, 'user')],
      overrides: {
        cliVersion: () => {
          reads += 1;
          return Promise.resolve('2.1.332');
        },
        validate: (_path, _cwd, version) => {
          versions.push(version);
          return Promise.resolve(JSON.stringify(deciding));
        },
      },
    });
    await c.prepareMods({ sessionId: 's1', cwds: [temp.dir] });
    expect(reads).toBe(1);
    expect(versions).toEqual(['2.1.332', '2.1.332']);
  });

  it('a version read that fails passes no version, so nothing is cached', async () => {
    const versions: (string | null)[] = [];
    const c = checks({
      list: [mod(PROBE, 'user')],
      overrides: {
        cliVersion: () => Promise.reject(new Error('claude --version failed')),
        validate: (_path, _cwd, version) => {
          versions.push(version);
          return Promise.resolve(JSON.stringify(deciding));
        },
      },
    });
    await c.prepareMods({ sessionId: 's1', cwds: [temp.dir] });
    expect(versions).toEqual([null]);
  });
});
