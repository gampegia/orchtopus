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
import type { ChainWatch } from './chain-watch';

/** The mod inputs of one session's files. */
export interface SessionMods {
  allowedMods: AllowedMod[];
  disabledPluginIds: string[];
  /** The session's fallback C notice; the service shows it once the session exists. */
  notice: SessionView['modsNotice'];
}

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
   * refusal text.
   */
  prepareMods(session: {
    sessionId: string;
    cwds: readonly [string, ...string[]];
  }): Promise<SessionMods>;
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

  const detect = async (cwd: string): Promise<DecidingMod[]> => {
    try {
      // Run in the folder, so its project-scope mods are listed too.
      return await detectDecidingMods({
        listPlugins: () => deps.claude(['plugin', 'list', '--json'], cwd),
        validate: (installPath) => deps.claude(['plugin', 'validate', installPath, '--json'], cwd),
      });
    } catch (error) {
      throw new Error(MODS_UNREADABLE_MESSAGE, { cause: error });
    }
  };

  const login = async (worktree: string): Promise<string | null> => {
    try {
      return await deps.claude(['auth', 'status', '--json'], worktree);
    } catch {
      return null;
    }
  };

  return {
    prepareMods: async ({ cwds }) => {
      await prepareGuard();
      const lists: DecidingMod[][] = [];
      // One after the other: each list runs `claude`, and a refusal names the first that failed.
      for (const cwd of cwds) lists.push(await detect(cwd));
      const deciding = mergeDeciding(lists);
      const [policy, loginText] = await Promise.all([deps.managedPolicy(), login(cwds[0])]);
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
      return { allowedMods, disabledPluginIds, notice: withExtra(plan.notice, extra, offCount) };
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
