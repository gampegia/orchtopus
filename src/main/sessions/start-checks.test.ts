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
