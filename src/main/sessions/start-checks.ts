// The M2 checks of a session start and resume (spec 2.3, 2.4, 3): the guard's hash check and
// restore, fallback C (detection, plan, notice), the project's danger rules and allow rules, and
// the per-session launch flags. The session service runs them before it writes the files.
import type { SessionView } from '../../shared/api-types';
import type { RuleDef, RuleSettings } from '../../shared/detector/types';
import {
  detectDecidingMods,
  parseLoginType,
  planFallbackC,
  type AllowedMod,
  type DecidingMod,
} from '../base-setup/fallback-c';
import { sessionLaunchFlags } from '../base-setup/launch-flags';
import type { RuleStore } from '../cases/types';
import type { AppDetector } from '../danger/app-detector';
import type { DataPaths } from '../data-folder';
import { GuardIntegrityError, prepareGuardForStart, type EventSink } from '../guard/integrity';
import type { GuardBundle } from '../guard/manifest';
import type { CachedValidate } from '../base-setup/validate-cache';
import type { ChainWatch } from './chain-watch';

/** The mod inputs of one session's files. */
export interface SessionMods {
  allowedMods: AllowedMod[];
  disabledPluginIds: string[];
  /** The session's fallback C notice; the service shows it once the session exists. */
  notice: SessionView['modsNotice'];
}

/** What one pass of the mods check read: the deciding mods of each folder and the login text. */
export interface ModsScan {
  byCwd: ReadonlyMap<string, readonly DecidingMod[]>;
  /** Stdout of `claude auth status --json`; null when it failed. */
  loginText: string | null;
}

/** A pass's mods, and what it read, for a later pass of the same start to reuse. */
export type PreparedMods = SessionMods & { scan: ModsScan };

/** At most this many `claude` calls run at once in one pass (plugin lists and validates). */
export const CLAUDE_CALLS_AT_ONCE = 4;

/** The danger rules of a project as the app detector loaded them. */
export interface SessionRules {
  /** True when they differ from the last load (the app's copy changed). */
  changed: boolean;
  ruleSettings: RuleSettings;
  projectRules: RuleDef[];
}

/** What the session service asks of M2; without it, sessions start on the fail-closed defaults. */
export interface SessionStartChecks {
  /**
   * Guard hash check (restore or refuse), then fallback C on the mods listed in each of `cwds`
   * (the folders whose project mods count: a mod listed in any of them is planned). Throws the
   * refusal text. With `earlier` (a pass of the same start seconds before), a folder it scanned
   * is not listed again and its login text is reused; the guard check runs every time.
   */
  prepareMods(session: {
    sessionId: string;
    cwds: readonly [string, ...string[]];
    earlier?: ModsScan;
  }): Promise<PreparedMods>;
  /** Shows (and keeps) the session's mods notice. */
  setNotice(sessionId: string, notice: SessionView['modsNotice']): void;
  rules(projectId: string): Promise<SessionRules>;
  allowRules(projectId: string): readonly string[];
  launchFlags(sessionId: string): string[];
  onResumed(sessionId: string): void;
}

export interface StartChecksDeps {
  paths: DataPaths;
  /** The guard bundle installed at app start; null when that install failed. */
  bundle: () => GuardBundle | null;
  emit: EventSink;
  /** Runs `claude <args>` in `cwd` and returns stdout; throws on a failed run. */
  claude: (args: readonly string[], cwd: string) => Promise<string>;
  /**
   * The validate cache. Without it every validate runs `claude plugin validate`. With it, the
   * Claude Code version is read fresh once per pass (`cliVersion`); no version, no caching.
   */
  validate?: CachedValidate;
  /** The Claude Code version, read in `cwd`; null or a throw means unknown. */
  cliVersion?: (cwd: string) => Promise<string | null>;
  managedPolicy: () => Promise<{ managedSettings: boolean; managedMcp: boolean }>;
  detector: Pick<AppDetector, 'loadRules'>;
  rules: Pick<RuleStore, 'listForProject'>;
  /** The chain check: mods it saw ahead of the guard are off in every later session. */
  chains: Pick<ChainWatch, 'forcedOff' | 'damaged' | 'reset'>;
  setModsNotice: (sessionId: string, notice: SessionView['modsNotice']) => void;
  onResumed: (sessionId: string) => void;
}

export const GUARD_MISSING_MESSAGE =
  'The Orchtopus guard could not be installed when Orchtopus started, so sessions cannot start safely. Restart Orchtopus.';
export const GUARD_CHANGED_MESSAGE =
  'The Orchtopus guard files were changed and could not be restored, so the session cannot start safely. Restart Orchtopus.';
/** Lead decision (Task 20c): an unreadable mods list refuses the start (fail closed). */
export const MODS_UNREADABLE_MESSAGE =
  'Orchtopus could not read your Claude Code mods (claude plugin list), so it cannot check that its guard runs first. Try again; if this keeps happening, check that claude plugin list --json works.';

/** Lead decision (fix round 1): which mods ran ahead is unknown, so every deciding mod is off. */
export const FORCED_LIST_DAMAGED_TEXT =
  'Orchtopus could not read its list of mods that ran ahead of its guard, so every mod that decides on commands is off in this session. Delete mods-ahead-of-guard.json.bad in the Orchtopus state folder to turn them back on.';

function names(ids: readonly string[]): string {
  if (ids.length <= 1) return ids.join('');
  return `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1] ?? ''}`;
}

/** The text for mods the chain check turned off (spec 2.4 has no text for it). */
export function forcedText(forced: readonly string[]): string {
  const one = forced.length === 1;
  return (
    `${names(forced)} ran ahead of the Orchtopus guard in an earlier session, so ` +
    `${one ? 'it is' : 'they are'} off in this session.`
  );
}

/**
 * The notice with `extra` added. The chip counts the deciding mods that are off; on a red
 * (whole-session) notice that count is its own chip already.
 */
function withExtra(
  notice: SessionView['modsNotice'],
  extra: string | null,
  offCount: number,
): SessionView['modsNotice'] {
  if (extra === null) return notice;
  return {
    chip: offCount === 1 ? '1 mod off' : `${String(offCount)} mods off`,
    text: notice === null ? extra : `${notice.text} ${extra}`,
    severity: notice?.severity ?? 'info',
  };
}

/**
 * The deciding mods of several lists, one entry per id. An id listed twice is trusted only as
 * far as both entries are: an unknown check or a scope other than the same one wins.
 */
export function mergeDeciding(lists: readonly (readonly DecidingMod[])[]): DecidingMod[] {
  const byId = new Map<string, DecidingMod>();
  for (const mod of lists.flat()) {
    const seen = byId.get(mod.id);
    if (seen === undefined) {
      byId.set(mod.id, { ...mod, patterns: [...mod.patterns] });
      continue;
    }
    byId.set(mod.id, {
      id: mod.id,
      // A different scope is never proven to load after the guard (only `user` is).
      scope: seen.scope === mod.scope ? seen.scope : seen.scope === 'user' ? mod.scope : seen.scope,
      patterns: [...new Set([...seen.patterns, ...mod.patterns])],
      unknown: seen.unknown || mod.unknown,
    });
  }
  return [...byId.values()];
}

/** Runs at most `size` tasks at once, the rest in call order. */
function limiter(size: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < size) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Hand the slot to the next task, or free it.
      const next = waiting.shift();
      if (next === undefined) active -= 1;
      else next();
    }
  };
}

export function createStartChecks(deps: StartChecksDeps): SessionStartChecks {
  const prepareGuard = async (): Promise<void> => {
    const bundle = deps.bundle();
    if (bundle === null) throw new Error(GUARD_MISSING_MESSAGE);
    try {
      await prepareGuardForStart(deps.paths, bundle, deps.emit);
    } catch (error) {
      if (error instanceof GuardIntegrityError) {
        throw new Error(GUARD_CHANGED_MESSAGE, { cause: error });
      }
      throw error;
    }
  };

  /** One pass's view of `claude`: bounded calls, and the version read once when it is needed. */
  const passCalls = (firstCwd: string) => {
    const limit = limiter(CLAUDE_CALLS_AT_ONCE);
    const claude = (args: readonly string[], cwd: string): Promise<string> =>
      limit(() => deps.claude(args, cwd));
    let version: Promise<string | null> | undefined;
    const readVersion = (): Promise<string | null> => {
      version ??= limit(async () => {
        try {
          return (await deps.cliVersion?.(firstCwd)) ?? null;
        } catch {
          return null;
        }
      });
      return version;
    };
    const cached = deps.validate;
    const validate = (installPath: string, cwd: string): Promise<string> =>
      cached === undefined
        ? claude(['plugin', 'validate', installPath, '--json'], cwd)
        : readVersion().then((v) => limit(() => cached(installPath, cwd, v)));
    return { claude, validate };
  };

  const detect = async (
    calls: ReturnType<typeof passCalls>,
    cwd: string,
  ): Promise<DecidingMod[]> => {
    try {
      // Run in the folder, so its project-scope mods are listed too.
      return await detectDecidingMods({
        listPlugins: () => calls.claude(['plugin', 'list', '--json'], cwd),
        validate: (installPath) => calls.validate(installPath, cwd),
      });
    } catch (error) {
      throw new Error(MODS_UNREADABLE_MESSAGE, { cause: error });
    }
  };

  const login = async (
    calls: ReturnType<typeof passCalls>,
    worktree: string,
  ): Promise<string | null> => {
    try {
      return await calls.claude(['auth', 'status', '--json'], worktree);
    } catch {
      return null;
    }
  };

  return {
    prepareMods: async ({ cwds, earlier }) => {
      await prepareGuard();
      const calls = passCalls(cwds[0]);
      const loginRead =
        earlier === undefined ? login(calls, cwds[0]) : Promise.resolve(earlier.loginText);
      // Side by side; a refusal still names the first folder (in input order) that failed.
      const settled = await Promise.allSettled(
        cwds.map((cwd) => {
          const known = earlier?.byCwd.get(cwd);
          return known === undefined ? detect(calls, cwd) : Promise.resolve([...known]);
        }),
      );
      const lists: DecidingMod[][] = [];
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason;
        lists.push(result.value);
      }
      const byCwd = new Map<string, readonly DecidingMod[]>();
      cwds.forEach((cwd, i) => byCwd.set(cwd, lists[i] ?? []));
      const deciding = mergeDeciding(lists);
      const [policy, loginText] = await Promise.all([deps.managedPolicy(), loginRead]);
      const plan = planFallbackC({ deciding, ...policy, login: parseLoginType(loginText) });
      const planned = plan.disabled.map((mod) => mod.id);
      const damaged = deps.chains.damaged();
      // Every saved id goes off; the notice names only the ones installed now.
      const forced = [
        ...deps.chains.forcedOff(),
        ...(damaged ? plan.allowed.map((m) => m.id) : []),
      ].filter((id, i, all) => !planned.includes(id) && all.indexOf(id) === i);
      const disabledPluginIds = [...planned, ...forced];
      const allowedMods = plan.allowed.filter((mod) => !forced.includes(mod.id));
      const named = forced.filter((id) => deciding.some((mod) => mod.id === id));
      const offCount = disabledPluginIds.filter((id) => deciding.some((m) => m.id === id)).length;
      // With nothing installed that it turns off, the damaged list changes nothing here.
      const extra =
        damaged && offCount > 0
          ? FORCED_LIST_DAMAGED_TEXT
          : named.length > 0
            ? forcedText(named)
            : null;
      return {
        allowedMods,
        disabledPluginIds,
        notice: withExtra(plan.notice, extra, offCount),
        scan: { byCwd, loginText },
      };
    },
    rules: async (projectId) => {
      const loaded = await deps.detector.loadRules(projectId);
      return {
        changed: loaded.changed,
        ruleSettings: loaded.ruleSettings,
        projectRules: loaded.projectRules,
      };
    },
    setNotice: (sessionId, notice) => {
      deps.setModsNotice(sessionId, notice);
    },
    allowRules: (projectId) => deps.rules.listForProject(projectId),
    launchFlags: (sessionId) => sessionLaunchFlags(deps.paths, sessionId),
    onResumed: (sessionId) => {
      // A resumed process may begin a new debug log: its chain lines are read from the start.
      deps.chains.reset(sessionId);
      deps.onResumed(sessionId);
    },
  };
}
