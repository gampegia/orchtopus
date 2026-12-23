// Sessions: start, open, stop, remove and reveal (spec sections 3, 4 and 8). Start, open, stop
// and remove are logged actions: the decision is in the event log before git or Claude Code
// runs, every finished step is logged with its result, and a repeat with the same action id
// continues at the first step without one. Calls are serialized per action and per session, so
// two requests never run the same side effect twice (ActionRunner.step has no in-flight guard).
//
// The service never writes `session.state` itself: the state tracker does, through
// onStartBegun, onProcessStarted, onStartFailed and clearStarting.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
// `dirname` gives the Claude Code config folder from its settings path.
import { dirname, win32 } from 'node:path';
import {
  STILL_STARTING_MESSAGE,
  type AppStatus,
  type SessionMode,
  type SessionView,
  type StreamMessage,
} from '../../shared/api-types';
import { assertSupportedClaudeVersion } from '../../shared/claude-version';
import type { RuleDef, RuleSettings } from '../../shared/detector/types';
import { sha256Hex } from '../../shared/hash';
import { validateTaskName } from '../../shared/task-name';
import type { AgentAdapter, SessionRef, TerminalSize } from '../adapter/agent-adapter';
import { START_TIMEOUT_MS } from '../adapter/background-adapter';
import type { TerminalRegistry } from '../adapter/terminals';
import type { HookTokens } from '../api/hook-tokens';
import type { RemovalEffects } from '../cases/types';
import { HttpError } from '../api/router';
import type { BuildingBlock } from '../base-setup/building-blocks';
import {
  checkDataFolderPath,
  DEFAULT_SSH_DENY,
  writeSessionFiles,
  type HookInvocation,
  type SessionFilesInput,
} from '../base-setup/settings';
import type { ClaudeConfigPaths } from '../claude/claude-home';
import { filterByCwd, type AgentEntry } from '../claude/agents';
import { debugLogFile, sessionFiles, type DataPaths } from '../data-folder';
import * as worktrees from '../git/worktrees';
// Git is resolved the way the git runner does.
import { findGitOnPath } from '../git/git';
import { samePath } from '../git/repo-info';
import type { AllowedMod } from '../base-setup/fallback-c';
import { gateClaudeVersion } from '../base-setup/version-gate';
import { projectConfigSchema, type ProjectConfig } from '../projects/project-config';
import { checkDotClaudeFolder } from '../projects/dot-claude-check';
import type { LastStart } from '../projects/project-service';
import { hooksDisabledBy, hooksDisabledNotice } from '../projects/setup-check';
import { spawnFile } from '../process/spawn';
import type { ActionRecord, ActionRunner } from '../store/actions';
import type { Store } from '../store/event-log';
import { sessionHasEvent } from '../store/event-rows';
import { systemRootDir } from '../system-root';
import {
  getSession,
  getSessionState,
  listActionsOfKind,
  listProjects,
  listSessions,
  type SessionRow,
} from '../store/projections';
import { splitStartParams, type StoredStartParams } from './start-params';
import type { ModsScan, PreparedMods, SessionStartChecks } from './start-checks';
import { hasEnded } from './state-rules';
import type { StateTracker } from './state-tracker';

export interface StartSessionInput {
  projectId: string;
  task: string;
  branch: string;
  base: 'remote' | 'local';
  prompt: string | null;
  model: string | null;
  effort: string | null;
  mode: SessionMode;
  requestId: string;
}

export type RevealTarget = 'explorer' | 'vscode';

/** The git operations the service uses; tests replace single ones. */
export interface GitOps {
  checkNewWorktree: typeof worktrees.checkNewWorktree;
  ensureWorktreesExcluded: typeof worktrees.ensureWorktreesExcluded;
  resolveBase: typeof worktrees.resolveBase;
  createWorktree: typeof worktrees.createWorktree;
  copyIntoWorktree: typeof worktrees.copyIntoWorktree;
  checkRemovable: typeof worktrees.checkRemovable;
  removeWorktree: typeof worktrees.removeWorktree;
  deleteUnusedBranch: typeof worktrees.deleteUnusedBranch;
}

/** Electron's shell, as far as the service needs it. */
export interface ShellOps {
  /** Resolves with an error text, or '' on success (shell.openPath). */
  openPath(path: string): Promise<string>;
  openExternal(url: string): Promise<void>;
}

export interface SessionServiceDeps {
  paths: DataPaths;
  store: Store;
  actions: ActionRunner;
  adapter: AgentAdapter;
  terminals: TerminalRegistry;
  tracker: StateTracker;
  rememberStart: (projectId: string, lastStart: LastStart) => Promise<void>;
  clock: () => string;
  now: () => number;
  /** The workflow instruction building block, loaded for each start. */
  instruction: () => BuildingBlock;
  /** How hooks call the launcher in bin\ (hookInvocation). */
  launcher: () => HookInvocation;
  /** The deny rule for the user's SSH key folder; defaults to the check T5 form. */
  denyHomeSsh?: string;
  cliStatus: () => AppStatus['cli'];
  /** Where Claude Code keeps its user settings; read for the hooks-disabled start hint. */
  claudePaths: ClaudeConfigPaths;
  publish: (message: StreamMessage) => void;
  sessionView: (sessionId: string) => SessionView | undefined;
  shell: ShellOps;
  /** One hook token per session (spec 1.2, 5.1): issued at start, deleted with the session. */
  hookTokens: HookTokens;
  /** True when `where code` finds VS Code; defaults to running `where code`. */
  whereCode?: () => Promise<boolean>;
  /** The M2 checks of every start and resume (guard, fallback C, rules, launch flags). */
  checks: SessionStartChecks;
  git?: Partial<GitOps>;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  /**
   * M3 wave 1 (A2): runs inside the transaction of the `session.removed` append and may only
   * append; its `settle` runs once that transaction committed. Default: no effects.
   */
  beforeRemove?: (sessionId: string) => RemovalEffects;
}

export interface SessionService {
  /** Starts a session; idempotent by action id (default: the request id). */
  start(input: StartSessionInput, actionId?: string): Promise<SessionView>;
  /**
   * Opens (or returns) the session's attach terminal. A stopped or failed session is resumed
   * first only with `resume: true` (the Resume button); otherwise this answers 409.
   */
  open(
    sessionId: string,
    size: TerminalSize,
    options?: { resume?: boolean },
  ): Promise<{ terminalId: string }>;
  /** 'already-stopped' when the state already says stopped: no CLI call is made. */
  stop(sessionId: string): Promise<'stopped' | 'already-stopped'>;
  /**
   * Stops the session, closes its terminal and removes its clean worktree; the branch stays.
   * Ignored files are deleted only when `deleteIgnored` names the digest of the list found now.
   */
  remove(
    sessionId: string,
    confirm: true,
    deleteIgnored?: { digest: string } | null,
  ): Promise<void>;
  reveal(sessionId: string, target: RevealTarget): Promise<void>;
  vscodeAvailable(): Promise<boolean>;
  /**
   * Writes the files of every stored session again (app start). The hook tokens are the
   * startup's: it loads them (or rewrites them all) before this runs.
   */
  rewriteSessionFiles(): Promise<void>;
  /**
   * Loads the project's danger rules; when they changed since the last load, the files of the
   * project's running sessions are written again before this resolves (spec 3, Task 8).
   */
  refreshRules(projectId: string): Promise<void>;
  /** Writes the files of the project's running sessions again (an allow rule was added). */
  rewriteProject(projectId: string): Promise<void>;
  /**
   * Types into the session's terminal, attaching one through the adapter when none is open
   * (the PTY delivery's `write`, spec 1.5). It asks `stillMay` again right before it types and
   * rejects without typing when the answer is no.
   */
  write(sessionId: string, text: string, stillMay: () => boolean): Promise<void>;
  /** Continues or ends the session actions a crash left pending (restart sequence). */
  resumePending(): Promise<void>;
  /**
   * Cancels a running start by its request id: logs the cancel and returns at once. The start
   * stops at its next checkpoint (an in-flight git or claude call finishes first), removes what
   * it made and its POST answers 409 START_CANCELLED. 404 for an unknown start; 409
   * CANCEL_TOO_LATE once it is done or `claude --bg` began.
   */
  cancelStart(requestId: string): void;
}

// The absolute git the app runs (git.ts lookup). On Windows never '' or a bare name;
// other platforms keep git.ts's bare 'git' (Orchtopus targets Windows).
function requireGitExe(): string {
  if (process.platform !== 'win32') return 'git';
  const git = findGitOnPath(process.env['PATH'] ?? '');
  if (git === null) throw new Error('Git was not found on PATH; sessions need it.');
  return git;
}

// The resume gate's reason when this app run could not rewrite the session files (F6).
const REWRITE_FAILED_MESSAGE =
  'The settings of this session could not be rewritten when Orchtopus started, so it cannot resume safely. Restart Orchtopus; if this happens again, start a new session.';

/** What the `validate` step decides once; a resumed start reads it from the log. */
interface StartPlan {
  sessionId: string;
  projectId: string;
  root: string;
  task: string;
  branch: string;
  worktree: string;
  remote: string | null;
  defaultBranch: string;
}

interface StartedIds {
  claudeSessionId: string;
  shortId: string;
  processStartedAt: string;
  adopted: boolean;
}

interface SessionParams {
  sessionId: string;
}

/** The logged params of `session.remove`; records logged before A5 have no `deleteIgnored`. */
interface RemoveParams extends SessionParams {
  confirm: true;
  deleteIgnored?: { digest: string } | null;
}

/** The 409 of a remove that would delete ignored files the user has not confirmed. */
function ignoredFilesError(list: worktrees.IgnoredList): HttpError {
  return new HttpError(409, worktrees.IGNORED_FILES_MESSAGE, undefined, {
    kind: 'ignored-files',
    entries: list.entries,
    more: list.more,
    digest: list.digest,
  });
}

export const MAX_START_ATTEMPTS = 2;
/** The answer of a cancelled start (its POST and its failed action). */
export const START_CANCELLED = 'Start cancelled.';
export const CANCEL_TOO_LATE =
  'Too late to cancel: the session is already starting. Remove it once it shows.';
const NO_SUCH_START = 'This start does not exist.';
/** The step a cancel logs on its start action; a resumed start honours it. */
const CANCEL_STEP = 'cancel';
/** Logged in the same tick as the last checkpoint: from here on a cancel is too late. */
const CANCEL_CLOSED_STEP = 'cancel-closed';
/** Allowed clock skew between this app and the start times Claude Code lists. */
export const TAKEOVER_SKEW_MS = 5_000;
/** `claude --bg` runs in the same tick as the step and is cut off after START_TIMEOUT_MS. */
export const TAKEOVER_WINDOW_MS = START_TIMEOUT_MS + TAKEOVER_SKEW_MS;
/** Thrown at a start's checkpoint once a cancel is logged. */
class StartCancelled extends Error {
  constructor() {
    super(START_CANCELLED);
  }
}
export const INTERRUPTED_TWICE = 'Start was interrupted twice';
const STOPPED_MESSAGE = 'This session is stopped. Press Resume to start it again.';
const NEVER_STARTED = 'This session never started; remove it and start again';
const OTHER_KIND = 'This request id was already used for another action.';
export const FIRST_PROMPT_NOT_SENT =
  'The first prompt was not sent. Send it again in the terminal.';
const BUSY_RETRY_MS = 250;
const BUSY_RETRY_TRIES = 20;
const WHERE_TIMEOUT_MS = 5_000;
/** The size of a terminal the PTY delivery attaches; the UI sends its own size when it connects. */
const DELIVERY_TERMINAL_SIZE: TerminalSize = { cols: 120, rows: 30 };
/** A project's rules as one load returned them; `load` counts the project's loads. */
interface LoadedRules {
  ruleSettings: RuleSettings;
  projectRules: RuleDef[];
  load: number;
}

/** The M2 inputs of one session's files. */
interface SessionPrep {
  /** Set by a start or resume; a rewrite keeps the shown notice. */
  notice?: SessionView['modsNotice'];
  projectAllowRules: readonly string[];
  allowedMods: readonly AllowedMod[];
  disabledPluginIds: readonly string[];
  ruleSettings: RuleSettings;
  projectRules: readonly RuleDef[];
  /** The rules load the files were written with (a start or resume; a rewrite has none). */
  rulesLoad?: number;
}

/** The mod inputs a session's files hold now; a missing or damaged file reads as none. */
async function modsInFiles(
  paths: DataPaths,
  sessionId: string,
): Promise<{ allowedMods: AllowedMod[]; disabledPluginIds: string[] }> {
  const files = sessionFiles(paths, sessionId);
  const read = async (file: string): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as unknown;
    } catch {
      return null;
    }
  };
  const allowed = (await read(files.modsAllowed)) as { mods?: unknown } | null;
  const settings = (await read(files.settings)) as { enabledPlugins?: unknown } | null;
  const plugins = settings?.enabledPlugins;
  return {
    allowedMods: Array.isArray(allowed?.mods) ? (allowed.mods as AllowedMod[]) : [],
    disabledPluginIds:
      typeof plugins === 'object' && plugins !== null
        ? Object.entries(plugins)
            .filter(([, on]) => on === false)
            .map(([id]) => id)
        : [],
  };
}

const defaultGit: GitOps = {
  checkNewWorktree: worktrees.checkNewWorktree,
  ensureWorktreesExcluded: worktrees.ensureWorktreesExcluded,
  resolveBase: worktrees.resolveBase,
  createWorktree: worktrees.createWorktree,
  copyIntoWorktree: worktrees.copyIntoWorktree,
  checkRemovable: worktrees.checkRemovable,
  removeWorktree: worktrees.removeWorktree,
  deleteUnusedBranch: worktrees.deleteUnusedBranch,
};

async function whereCode(): Promise<boolean> {
  let file: string;
  try {
    file = win32.join(systemRootDir(), 'System32', 'where.exe');
  } catch {
    return false;
  }
  const outcome = await spawnFile('where-code', {
    file,
    args: ['code'],
    cwd: homedir(),
    timeoutMs: WHERE_TIMEOUT_MS,
  });
  return outcome.kind === 'exit' && outcome.code === 0;
}

/** The vscode:// link for a folder; each path segment is encoded, so # and ? stay in the path. */
export function vscodeFileUrl(path: string): string {
  const segments = path
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => (/^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)));
  return `vscode://file/${segments.join('/')}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The remote the base is fetched from: origin when there is one, else the first. */
function baseRemote(config: ProjectConfig): string | null {
  return (config.remotes.find((r) => r.name === 'origin') ?? config.remotes[0])?.name ?? null;
}

/** Newest background entry in a folder, from the agents list. */
function newestIn(entries: readonly AgentEntry[], cwd: string): AgentEntry | undefined {
  return filterByCwd(entries, cwd)
    .filter((e) => e.kind === 'background' && e.sessionId !== null)
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
}

/**
 * The session a start launched itself, found again after a crash: alive, in exactly the start's
 * worktree, with the name the start gave it, and started within the launch window after `since`
 * (when its cancel window first closed). A start time later than `checkedAt` is not believed. Only
 * one attempt can have launched before the check, right after `since`, so the oldest match wins.
 */
export function takeoverCandidate(
  entries: readonly AgentEntry[],
  worktree: string,
  since: number,
  name: string,
  checkedAt: number,
): AgentEntry | undefined {
  const earliest = since - TAKEOVER_SKEW_MS;
  const latest = Math.min(since + TAKEOVER_WINDOW_MS, checkedAt + TAKEOVER_SKEW_MS);
  return entries
    .filter(
      (e) =>
        e.kind === 'background' &&
        e.sessionId !== null &&
        e.name === name &&
        !hasEnded(e) &&
        e.startedAt !== null &&
        e.startedAt >= earliest &&
        e.startedAt <= latest &&
        samePath(e.cwd, worktree),
    )
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))[0];
}

export function createSessionService(deps: SessionServiceDeps): SessionService {
  const { paths, store, actions, adapter, terminals, tracker, clock, now } = deps;
  const db = store.db;
  const git: GitOps = { ...defaultGit, ...deps.git };
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const log = (text: string): void => deps.log?.(text);

  // First prompts by start action id, kept until the claude-bg step is done (spec 5.4).
  const prompts = new Map<string, string>();

  // A start whose action is not logged yet (it is still being checked) keeps its cancel here;
  // once logged, the cancel is a step in the log, and so is the end of the cancel window
  // (CANCEL_CLOSED_STEP), so a crash never turns a too-late cancel into a cleanup.
  const unloggedStarts = new Map<string, { cancelled: boolean; callers: number }>();
  const hasStep = (actionId: string, name: string): boolean =>
    actions.get(actionId)?.steps.some((step) => step.name === name) === true;
  /** A cancel the start must still honour: logged, and logged before the window closed. */
  const cancelLogged = (actionId: string): boolean =>
    hasStep(actionId, CANCEL_STEP) && !hasStep(actionId, CANCEL_CLOSED_STEP);
  /** A checkpoint of a start: stops it once a cancel is logged. */
  const cancelPoint = (actionId: string): void => {
    if (cancelLogged(actionId)) throw new StartCancelled();
  };

  // One chain per key: an action id, a session id, or 'start' for validate-and-begin.
  const chains = new Map<string, Promise<unknown>>();
  const serialize = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = chains.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.catch(() => undefined);
    chains.set(key, settled);
    void settled.then(() => {
      if (chains.get(key) === settled) chains.delete(key);
    });
    return next;
  };

  const projectConfig = (projectId: string): ProjectConfig => {
    const row = listProjects(db).find((p) => p.id === projectId);
    if (!row) throw new HttpError(404, 'This project does not exist.', 'projectId');
    const parsed = projectConfigSchema.safeParse(row.config);
    if (!parsed.success) throw new HttpError(500, 'The project config is damaged.');
    return parsed.data;
  };

  const findSession = (sessionId: string): SessionRow => {
    const row = getSession(db, sessionId);
    if (!row) throw new HttpError(404, 'This session does not exist.');
    return row;
  };

  const view = (sessionId: string): SessionView => {
    const found = deps.sessionView(sessionId);
    if (!found) throw new HttpError(404, 'This session does not exist.');
    return found;
  };

  const planOf = (record: ActionRecord): StartPlan | undefined =>
    record.steps.find((s) => s.name === 'validate')?.result as StartPlan | undefined;

  /** The pending start or open action of a session, if any. */
  const pendingFor = (sessionId: string): ActionRecord | undefined =>
    actions.pending().find((record) => {
      if (record.kind === 'session.start') return planOf(record)?.sessionId === sessionId;
      if (record.kind === 'session.open') {
        return (record.params as SessionParams).sessionId === sessionId;
      }
      return false;
    });

  const makePlan = (input: StoredStartParams | StartSessionInput, sessionId: string): StartPlan => {
    const config = projectConfig(input.projectId);
    return {
      sessionId,
      projectId: input.projectId,
      root: config.path,
      task: input.task,
      branch: input.branch,
      worktree: worktrees.worktreePath(config.path, input.task),
      remote: baseRemote(config),
      defaultBranch: config.defaultBranch,
    };
  };

  /** Checks a new start before anything is logged; throws 4xx with the field. */
  const validateNew = async (input: StartSessionInput): Promise<StartPlan> => {
    const cli = deps.cliStatus();
    if (!cli.found) {
      throw new HttpError(409, 'Claude Code was not found. Install it, then restart Orchtopus.');
    }
    // The version floor (spec 2.7): refused with the update command before anything is logged.
    try {
      assertSupportedClaudeVersion(cli.version);
    } catch (error) {
      throw new HttpError(409, message(error));
    }
    const dataProblem = checkDataFolderPath(paths);
    if (dataProblem !== null) throw new HttpError(409, dataProblem);
    // The name is checked before it becomes part of a path.
    const nameError = validateTaskName(input.task);
    if (nameError !== null) throw new HttpError(422, nameError, 'task');
    const plan = makePlan(input, randomUUID());
    // Before anything is logged: the deny paths and the worktree placement assume a real folder.
    const plainProblem = await checkDotClaudeFolder(plan.root, 'repository');
    if (plainProblem !== null) throw new HttpError(409, plainProblem);
    const taken = `A session named ${input.task} already exists. Pick another task name.`;
    if (listSessions(db).some((s) => s.projectId === input.projectId && s.task === input.task)) {
      throw new HttpError(422, taken, 'task');
    }
    for (const record of actions.pending()) {
      const params = record.params as Partial<StoredStartParams>;
      if (
        record.kind === 'session.start' &&
        params.projectId === input.projectId &&
        params.task === input.task
      ) {
        throw new HttpError(422, taken, 'task');
      }
      // A start that has not made its branch yet would lose the race against this one.
      if (
        record.kind === 'session.start' &&
        params.projectId === input.projectId &&
        params.branch === input.branch
      ) {
        throw new HttpError(
          422,
          `A session is already starting on the branch ${input.branch}. Pick another branch.`,
          'branch',
        );
      }
    }
    if (existsSync(plan.worktree)) {
      throw new HttpError(
        422,
        `A worktree named ${input.task} already exists. Pick another task name.`,
        'task',
      );
    }
    // Name and folder are checked above, so what is left is about the branch.
    const branchError = await git.checkNewWorktree(plan.root, input.task, input.branch);
    if (branchError !== null) throw new HttpError(422, branchError, 'branch');
    return plan;
  };

  const sessionCreated = (plan: StartPlan, input: StoredStartParams): void => {
    store.append({
      id: `session:${plan.sessionId}:created`,
      type: 'session.created',
      at: clock(),
      projectId: plan.projectId,
      sessionId: plan.sessionId,
      payload: {
        task: plan.task,
        branch: plan.branch,
        worktreePath: plan.worktree,
        type: 'feature',
        mode: input.mode,
        model: input.model,
        effort: input.effort,
      },
    });
  };

  // Sessions whose files this app run could not rewrite; the resume gate refuses them (F6).
  const rewriteFailed = new Set<string>();
  // The mod inputs each session's files were last written with (this app run).
  const modsBySession = new Map<
    string,
    { allowedMods: AllowedMod[]; disabledPluginIds: string[] }
  >();

  const filesInput = (
    config: ProjectConfig,
    branch: string,
    session: { sessionId: string; worktree: string; projectId: string },
    prep: SessionPrep,
  ): SessionFilesInput => ({
    launcher: deps.launcher(),
    remotes: config.remotes,
    projectName: config.name,
    denyHomeSsh: deps.denyHomeSsh ?? DEFAULT_SSH_DENY,
    instruction: deps.instruction(),
    branch,
    defaultBranch: config.defaultBranch,
    sessionId: session.sessionId,
    worktree: session.worktree,
    projectId: session.projectId,
    home: homedir(),
    // The folder of Claude Code's user settings (CLAUDE_CONFIG_DIR aware).
    claudeConfigDir: dirname(deps.claudePaths.userSettings),
    claudeVersion: deps.cliStatus().version,
    dataDir: paths.root,
    // The default branch is the protected branch of spec 3 (push-protected-branch).
    protectedBranches: [config.defaultBranch],
    // The git the app itself runs; no git means no session (the worktree needs it).
    gitExe: requireGitExe(),
    projectAllowRules: prep.projectAllowRules,
    allowedMods: prep.allowedMods,
    disabledPluginIds: prep.disabledPluginIds,
    ruleSettings: prep.ruleSettings,
    projectRules: prep.projectRules,
  });

  /** The rules part of a prep: the project's allow rules and danger rules. */
  const rulesPrep = (
    projectId: string,
    rules: LoadedRules,
  ): Pick<SessionPrep, 'projectAllowRules' | 'ruleSettings' | 'projectRules' | 'rulesLoad'> => ({
    projectAllowRules: deps.checks.allowRules(projectId),
    ruleSettings: rules.ruleSettings,
    projectRules: rules.projectRules,
    rulesLoad: rules.load,
  });

  /** The prep of a rewrite: the mods the session's files were written with, the rules now. */
  const rewritePrep = async (row: SessionRow, rules: LoadedRules): Promise<SessionPrep> => {
    const mods = modsBySession.get(row.id) ?? (await modsInFiles(paths, row.id));
    return { ...mods, ...rulesPrep(row.projectId, rules) };
  };

  const writeFilesOf = async (row: SessionRow, prep: SessionPrep): Promise<void> => {
    await writeSessionFiles(
      paths,
      filesInput(
        projectConfig(row.projectId),
        row.branch,
        { sessionId: row.id, worktree: row.worktreePath, projectId: row.projectId },
        prep,
      ),
    );
    rewriteFailed.delete(row.id);
  };

  /** Writes the files of the project's running sessions (not `except`) with `rules`. */
  const rewriteRunning = async (
    projectId: string,
    rules: LoadedRules,
    except: string | null,
  ): Promise<void> => {
    for (const row of listSessions(db)) {
      if (row.projectId !== projectId || row.id === except) continue;
      const word = getSessionState(db, row.id)?.word;
      if (word === 'stopped' || word === 'failed') continue;
      // A start that has not written its files yet writes them itself.
      if (!existsSync(sessionFiles(paths, row.id).settings)) continue;
      try {
        await writeFilesOf(row, await rewritePrep(row, rules));
      } catch (error) {
        rewriteFailed.add(row.id);
        log(`Could not rewrite the session files of ${row.id}: ${message(error)}`);
      }
    }
  };

  // The last rules each project's files were written with, for a rewrite after an allow rule.
  const rulesByProject = new Map<string, LoadedRules>();
  let rulesLoads = 0;

  /** Loads the project's rules (the app detector's copy). */
  const fetchRules = async (projectId: string) => {
    const loaded = await deps.checks.rules(projectId);
    rulesLoads += 1;
    const rules: LoadedRules = {
      ruleSettings: loaded.ruleSettings,
      projectRules: loaded.projectRules,
      load: rulesLoads,
    };
    rulesByProject.set(projectId, rules);
    return { rules, changed: loaded.changed };
  };

  // One rules job per project at a time (a load, a rewrite, a session's own write): a second
  // caller waits until the first one's files are written, so no classify answers before a changed
  // file reached every running session, and no older write lands after a newer one.
  const projectQueues = new Map<string, Promise<unknown>>();
  const inProjectQueue = <T>(projectId: string, run: () => Promise<T>): Promise<T> => {
    const previous = projectQueues.get(projectId) ?? Promise.resolve();
    const next = previous.then(run, run);
    projectQueues.set(projectId, next);
    const cleanup = (): void => {
      if (projectQueues.get(projectId) === next) projectQueues.delete(projectId);
    };
    next.then(cleanup, cleanup);
    return next;
  };

  /** Loads the project's rules; a change reaches the other running sessions first. */
  const loadRules = (projectId: string, except: string | null): Promise<LoadedRules> =>
    inProjectQueue(projectId, async () => {
      const fetched = await fetchRules(projectId);
      if (fetched.changed) await rewriteRunning(projectId, fetched.rules, except);
      return fetched.rules;
    });

  /**
   * After a session wrote its own files with `used`: when a newer rules load landed meanwhile, or
   * an allow rule was added or removed, the files are written again (in the queue, so nothing
   * older lands after it).
   */
  const catchUpRules = (row: SessionRow, used: SessionPrep): Promise<void> =>
    inProjectQueue(row.projectId, async () => {
      const latest = rulesByProject.get(row.projectId);
      if (latest === undefined) return;
      const allow = deps.checks.allowRules(row.projectId);
      const sameAllow =
        allow.length === used.projectAllowRules.length &&
        allow.every((rule, i) => rule === used.projectAllowRules[i]);
      if (latest.load === used.rulesLoad && sameAllow) return;
      await writeFilesOf(row, await rewritePrep(row, latest));
    });

  /**
   * Before the files of a start or resume: the version floor, the guard and fallback C, and the
   * project's rules (spec 2.3, 2.4, 2.7). Throws the refusal text. `cwds` are the folders whose
   * project mods count: the repository (and later the worktree) for a new start, the worktree
   * for a resume.
   */
  const prepare = async (session: {
    sessionId: string;
    projectId: string;
    cwds: readonly [string, ...string[]];
  }): Promise<{ prep: SessionPrep; scan: ModsScan }> => {
    await gateClaudeVersion(() => Promise.resolve(deps.cliStatus().version));
    const { scan, ...mods } = await prepareMods(session);
    const rules = await loadRules(session.projectId, session.sessionId);
    return { prep: { ...mods, ...rulesPrep(session.projectId, rules) }, scan };
  };

  /**
   * Fallback C for the session's files; the plan is what its files are written with. `earlier`
   * is a pass of the same start: the folders it scanned are not scanned again (F1).
   */
  const prepareMods = async (session: {
    sessionId: string;
    cwds: readonly [string, ...string[]];
    earlier?: ModsScan;
  }): Promise<PreparedMods> => {
    const began = deps.now();
    const mods = await deps.checks.prepareMods({
      sessionId: session.sessionId,
      cwds: session.cwds,
      ...(session.earlier === undefined ? {} : { earlier: session.earlier }),
    });
    // A timing line, not an action step: the gaps between logged steps stay attributable.
    log(
      `Mods check of ${session.sessionId} (${String(session.cwds.length)} folder(s), ` +
        `${session.earlier === undefined ? 'full' : 'reusing the first pass'}) took ` +
        `${String(deps.now() - began)} ms`,
    );
    modsBySession.set(session.sessionId, {
      allowedMods: mods.allowedMods,
      disabledPluginIds: mods.disabledPluginIds,
    });
    return mods;
  };

  const runStart = async (actionId: string): Promise<SessionView> => {
    const record = actions.get(actionId);
    if (!record) throw new Error(`unknown action ${actionId}`);
    const input = record.params as StoredStartParams;
    let plan: StartPlan | undefined;
    let created = false;
    try {
      plan = await actions.step(actionId, 'validate', () =>
        Promise.resolve(makePlan(input, randomUUID())),
      );
      const p = plan;
      cancelPoint(actionId);
      await actions.step(actionId, 'exclude', async () => {
        const result = await git.ensureWorktreesExcluded(p.root);
        if (typeof result === 'object') throw new HttpError(409, result.refused);
        return result;
      });
      const base = await actions.step(actionId, 'base', () =>
        git.resolveBase(p.root, p.remote, p.defaultBranch, input.base === 'local'),
      );
      if (base.fetchFailed) {
        const text = base.message ?? 'Fetching the default branch failed.';
        actions.finish(actionId, { fetchFailed: true, message: text });
        throw new HttpError(409, text, 'base');
      }
      cancelPoint(actionId);
      // A resumed attempt may find the session of its first attempt: a refusal then shows on it.
      created = getSession(db, p.sessionId) !== undefined;
      // Before the session and its worktree exist, so a refused start leaves nothing behind
      // (spec 2.3, 2.4, 2.7). Not a logged step: a resumed start checks again.
      const first = await prepare({
        sessionId: p.sessionId,
        projectId: p.projectId,
        cwds: [p.root],
      });
      let prep = first.prep;
      cancelPoint(actionId);
      // Logged before git worktree add runs; the session shows "Starting" from here on.
      sessionCreated(p, input);
      deps.checks.setNotice(p.sessionId, prep.notice ?? null);
      created = true;
      tracker.onStartBegun(p.sessionId);
      await actions.step(actionId, 'worktree', () =>
        git.createWorktree({ root: p.root, task: p.task, branch: p.branch, base: base.base }),
      );
      cancelPoint(actionId);
      const config = projectConfig(p.projectId);
      const copy = await actions.step(actionId, 'copy', () =>
        git.copyIntoWorktree(p.root, p.worktree, config.copyList),
      );
      cancelPoint(actionId);
      // The copy list or a tracked link may have put a link where .claude belongs.
      await actions.step(actionId, 'dot-claude', async () => {
        const problem = await checkDotClaudeFolder(p.worktree, 'worktree');
        if (problem !== null) throw new Error(problem);
        return true;
      });
      // The session runs in the worktree, built from the base branch: its project mods can differ
      // from the repository's checkout. A mod listed in either folder is planned (fail closed).
      // The repository's scan and login type are seconds old: only the worktree is scanned (F1).
      const both = await prepareMods({
        sessionId: p.sessionId,
        cwds: [p.root, p.worktree],
        earlier: first.scan,
      });
      prep = {
        ...prep,
        allowedMods: both.allowedMods,
        disabledPluginIds: both.disabledPluginIds,
        notice: both.notice,
      };
      deps.checks.setNotice(p.sessionId, prep.notice ?? null);
      // Not a logged step: the token must never reach the log. A resumed start issues a new one,
      // which the helper reads from the file at its next call.
      await deps.hookTokens.issue(p.sessionId);
      cancelPoint(actionId);
      // Not a logged step either: every attempt writes the files with its own plan, so the mods
      // the session launches with are the ones its notice names.
      const files = await writeSessionFiles(
        paths,
        filesInput(
          config,
          p.branch,
          { sessionId: p.sessionId, worktree: p.worktree, projectId: p.projectId },
          prep,
        ),
      );
      const createdRow = getSession(db, p.sessionId);
      if (createdRow) await catchUpRules(createdRow, prep);
      // A crash between claude --bg and its log entry: only an earlier attempt that closed the
      // cancel window can have launched a session, so only then is one looked for. A session that
      // is still alive is adopted; one that ended meanwhile is not, and a new one starts.
      const closed = record.steps.find((step) => step.name === CANCEL_CLOSED_STEP);
      const launchLogged = record.steps.some((step) => step.name === 'claude-bg');
      let found: StartedIds | null = null;
      if (closed !== undefined && !launchLogged) {
        const step = `takeover-check-${String(record.attempts)}`;
        found = await actions.step(actionId, step, async () => {
          let entries: AgentEntry[];
          try {
            entries = await adapter.list();
          } catch (error) {
            throw new Error('Claude Code is not reachable. Try again.', { cause: error });
          }
          const entry = takeoverCandidate(
            entries,
            p.worktree,
            Date.parse(closed.at),
            p.task,
            now(),
          );
          if (entry?.sessionId == null) return null;
          return {
            claudeSessionId: entry.sessionId,
            shortId: entry.id,
            processStartedAt: new Date(entry.startedAt ?? now()).toISOString(),
            adopted: true,
          } satisfies StartedIds;
        });
      }
      // The last checkpoint: from here on a cancel is too late (same tick as the check). When an
      // earlier attempt closed the window already, both lines change nothing.
      cancelPoint(actionId);
      actions.mark(actionId, CANCEL_CLOSED_STEP, { at: clock() });
      const ids = await actions.step(actionId, 'claude-bg', async (): Promise<StartedIds> => {
        if (found !== null) return found;
        // The text lives only in this process's memory. After a crash before this step the
        // session starts without it, and the user is told (spec 5.4).
        const prompt = prompts.get(actionId) ?? null;
        if (prompt === null && input.promptLength > 0) {
          tracker.setNotice(p.sessionId, FIRST_PROMPT_NOT_SENT);
        }
        // The spawn time, so a first prompt can never predate the process start.
        const spawnedAt = now();
        const started = await adapter.start({
          cwd: p.worktree,
          settingsFile: files.settings,
          systemPromptFile: files.systemPrompt,
          name: p.task,
          mode: input.mode,
          model: input.model,
          effort: input.effort,
          prompt,
          agentsJson: null,
          pluginDirs: [],
          launchFlags: deps.checks.launchFlags(p.sessionId),
        });
        return {
          claudeSessionId: started.sessionId,
          shortId: started.shortId,
          processStartedAt: new Date(spawnedAt).toISOString(),
          adopted: false,
        };
      });
      prompts.delete(actionId);
      await actions.step(actionId, 'record', () => {
        store.append({
          id: `session:${p.sessionId}:started:${actionId}`,
          type: 'session.started',
          at: clock(),
          projectId: p.projectId,
          sessionId: p.sessionId,
          payload: {
            claudeSessionId: ids.claudeSessionId,
            shortId: ids.shortId,
            processStartedAt: ids.processStartedAt,
          },
        });
        return Promise.resolve(true);
      });
      tracker.onProcessStarted(p.sessionId);
      try {
        await deps.rememberStart(p.projectId, {
          model: input.model,
          effort: input.effort,
          mode: input.mode,
        });
      } catch (error) {
        log(`Could not remember the start values: ${message(error)}`);
      }
      const hints = copy.missing.map((entry) => `${entry} was not found in the main folder.`);
      // Claude Code reads the project settings of the folder it runs in: the session's worktree.
      const hooksOff = await hooksDisabledBy(deps.claudePaths, p.worktree);
      if (hooksOff !== null) hints.push(hooksDisabledNotice(hooksOff));
      actions.finish(actionId, { sessionId: p.sessionId, hints });
      return view(p.sessionId);
    } catch (error) {
      // A logged cancel wins over any other error of a step that was still running.
      if (
        plan !== undefined &&
        actions.get(actionId)?.status === 'pending' &&
        cancelLogged(actionId)
      ) {
        return await endCancelled(actionId, plan);
      }
      const text = message(error);
      if (actions.get(actionId)?.status === 'pending') actions.fail(actionId, text);
      if (created && plan !== undefined) {
        // The worktree stays; the session shows the reason until it is removed.
        tracker.onStartFailed(plan.sessionId, text);
        return view(plan.sessionId);
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, text);
    } finally {
      // A start that ends here, done or failed, never needs the text again.
      prompts.delete(actionId);
    }
  };

  /** A start whose action is already finished or failed: answer as the first time. */
  const answerFinished = (record: ActionRecord): SessionView => {
    const result = record.result as { sessionId?: string; fetchFailed?: boolean; message?: string };
    if (record.status === 'done') {
      if (result.fetchFailed === true) {
        throw new HttpError(409, result.message ?? 'Fetching the default branch failed.', 'base');
      }
      if (result.sessionId !== undefined) return view(result.sessionId);
    }
    const sessionId = planOf(record)?.sessionId;
    if (sessionId !== undefined && getSession(db, sessionId)) return view(sessionId);
    throw new HttpError(409, record.error ?? 'This request failed before.');
  };

  /**
   * Continues the start action `actionId`, or begins it from `input` when none is logged. A
   * continued start uses its logged params; its prompt text is known only to this process.
   */
  const startAction = (actionId: string, input: StartSessionInput | null) =>
    serialize(`action:${actionId}`, async () => {
      const existing = actions.get(actionId);
      if (existing && existing.kind !== 'session.start') throw new HttpError(409, OTHER_KIND);
      if (existing && existing.status !== 'pending') return answerFinished(existing);
      if (existing) {
        // Read inside this chain, so the count is never stale: a start cut off twice (two
        // crashes, or a client retrying a stuck start) gets no third attempt.
        // A logged cancel is always honoured, however often the start was cut off.
        if (existing.attempts >= MAX_START_ATTEMPTS && !cancelLogged(actionId)) {
          const failed = actions.fail(actionId, INTERRUPTED_TWICE);
          const sessionId = planOf(failed)?.sessionId;
          if (sessionId !== undefined) tracker.onStartFailed(sessionId, INTERRUPTED_TWICE);
          return answerFinished(failed);
        }
        actions.begin('session.start', existing.params, actionId);
        // A client retry after a crash carries the text again; take it when it is the logged one.
        const logged = (existing.params as Partial<StoredStartParams>).promptSha256;
        if (input?.prompt != null && logged != null && sha256Hex(input.prompt) === logged) {
          prompts.set(actionId, input.prompt);
        }
      } else if (input === null) {
        throw new Error(`unknown action ${actionId}`);
      } else {
        // Validate and begin one at a time, so two starts cannot take the same task name.
        await serialize('start', async () => {
          const plan = await validateNew(input);
          // Cancelled while it was checked: nothing is logged, so nothing is left behind.
          if (unloggedStarts.get(actionId)?.cancelled === true) {
            throw new HttpError(409, START_CANCELLED);
          }
          // The project may have been removed while validateNew awaited git: nothing is
          // logged yet, so a plain 404 is the right answer.
          projectConfig(input.projectId);
          // A remove that is logged but not finished still has its row: refuse here, in the
          // same tick as the check above, so the start cannot slip in behind it.
          if (
            actions
              .pending()
              .some(
                (record) =>
                  record.kind === 'project.remove' &&
                  (record.params as Partial<{ projectId: string }>).projectId === input.projectId,
              )
          ) {
            throw new HttpError(409, 'This project is being removed.');
          }
          const { stored, prompt } = splitStartParams(input);
          actions.begin('session.start', stored, actionId);
          await actions.step(actionId, 'validate', () => Promise.resolve(plan));
          // Only now: if a step above throws, runStart (whose finally clears it) never runs.
          if (prompt !== null) prompts.set(actionId, prompt);
        });
      }
      return runStart(actionId);
    });

  const start = async (
    input: StartSessionInput,
    actionId: string = input.requestId,
  ): Promise<SessionView> => {
    // Known to cancelStart before its action is logged (validateNew runs git first).
    const entry = unloggedStarts.get(actionId) ?? { cancelled: false, callers: 0 };
    entry.callers += 1;
    unloggedStarts.set(actionId, entry);
    try {
      return await startAction(actionId, input);
    } finally {
      entry.callers -= 1;
      if (entry.callers === 0) unloggedStarts.delete(actionId);
    }
  };

  const cancelStart = (requestId: string): void => {
    const record = actions.get(requestId);
    if (record === undefined) {
      const entry = unloggedStarts.get(requestId);
      if (entry === undefined) throw new HttpError(404, NO_SUCH_START);
      entry.cancelled = true;
      return;
    }
    if (record.kind !== 'session.start') throw new HttpError(404, NO_SUCH_START);
    if (
      record.status !== 'pending' ||
      record.steps.some((step) => step.name === CANCEL_CLOSED_STEP || step.name === 'claude-bg')
    ) {
      throw new HttpError(409, CANCEL_TOO_LATE);
    }
    // Logged before the start acts on it: a crash never resumes a cancelled start.
    actions.mark(requestId, CANCEL_STEP, { at: clock() });
  };

  const refOf = (row: SessionRow): SessionRef => {
    if (row.claudeSessionId === null || row.shortId === null) {
      throw new HttpError(409, NEVER_STARTED);
    }
    return { sessionId: row.claudeSessionId, shortId: row.shortId, cwd: row.worktreePath };
  };

  const runResume = async (actionId: string, row: SessionRow): Promise<void> => {
    const ref = refOf(row);
    tracker.onStartBegun(row.id);
    try {
      // The resume gate (fix round 1, F6): the version floor, and current files.
      await gateClaudeVersion(() => Promise.resolve(deps.cliStatus().version));
      if (rewriteFailed.has(row.id)) throw new Error(REWRITE_FAILED_MESSAGE);
      // The guard, the mods and the rules may have changed since the last start (spec 2.3, 2.4).
      const { prep } = await prepare({
        sessionId: row.id,
        projectId: row.projectId,
        cwds: [row.worktreePath],
      });
      deps.checks.setNotice(row.id, prep.notice ?? null);
      await writeFilesOf(row, prep);
      await catchUpRules(row, prep);
      const flags = deps.checks.launchFlags(row.id);
      const resumed = await actions.step(actionId, 'resume', async () => {
        const spawnedAt = now();
        await adapter.resume(ref, flags);
        // The agents list may show a new short id for the resumed process.
        let shortId = ref.shortId;
        try {
          const entry = (await adapter.list())
            .filter((e) => e.sessionId === ref.sessionId)
            .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
          if (entry) shortId = entry.id;
        } catch {
          // Keep the stored short id; the poller corrects it later.
        }
        return { shortId, processStartedAt: new Date(spawnedAt).toISOString() };
      });
      store.append({
        id: `session:${row.id}:started:${actionId}`,
        type: 'session.started',
        at: clock(),
        projectId: row.projectId,
        sessionId: row.id,
        payload: {
          claudeSessionId: ref.sessionId,
          shortId: resumed.shortId,
          processStartedAt: resumed.processStartedAt,
        },
      });
      tracker.onProcessStarted(row.id);
      actions.finish(actionId, null);
      // Releases of the old process end; a turn not typed yet never reaches the new one (1.5).
      deps.checks.onResumed(row.id);
    } catch (error) {
      const text = message(error);
      if (actions.get(actionId)?.status === 'pending') actions.fail(actionId, text);
      tracker.onStartFailed(row.id, text);
      throw new HttpError(409, text);
    }
  };

  const open = (sessionId: string, size: TerminalSize, options?: { resume?: boolean }) =>
    serialize(`session:${sessionId}`, async () => {
      findSession(sessionId);
      // Lock order: a `session:` chain may wait for an `action:` chain (here), never the
      // reverse. Code inside an `action:` chain must not wait for a `session:` chain, or the
      // two would deadlock.
      // A start that runs in this process: wait for it, so a session selected right after its
      // row appears opens without a 409. A pending start that is not running still answers 409.
      const pending = pendingFor(sessionId);
      if (pending?.kind === 'session.start') await chains.get(`action:${pending.id}`);
      if (pendingFor(sessionId)) throw new HttpError(409, STILL_STARTING_MESSAGE);
      let row = findSession(sessionId);
      refOf(row);
      const word = getSessionState(db, sessionId)?.word;
      if (word === 'stopped' || word === 'failed') {
        // Looking at a session must not start a process or spend usage.
        if (options?.resume !== true) throw new HttpError(409, STOPPED_MESSAGE);
        // Before anything is logged: a refused resume leaves the session stopped.
        const linked = await checkDotClaudeFolder(row.worktreePath, 'worktree');
        if (linked !== null) throw new HttpError(409, linked);
        const params: SessionParams = { sessionId };
        const record = actions.begin('session.open', params);
        // The process is gone, so any attach PTY left from it is dead even if its exit has
        // not been reported yet; the resumed process gets a fresh one.
        await terminals.closeSession(sessionId);
        await runResume(record.id, row);
        row = findSession(sessionId);
      }
      const terminalId = await terminals.openForSession(sessionId, refOf(row), size);
      return { terminalId };
    });

  /**
   * Stops the session's process; false when it never started (nothing to stop). A start whose
   * `claude --bg` timed out has no recorded ids but may have created a session, so the agents
   * list is searched by the worktree path (a list error throws, like a stop error).
   */
  const stopProcess = async (row: SessionRow): Promise<boolean> => {
    if (row.claudeSessionId === null || row.shortId === null) {
      const found = newestIn(await adapter.list(), row.worktreePath);
      if (found?.sessionId == null) return false;
      await adapter.stop({ sessionId: found.sessionId, shortId: found.id, cwd: row.worktreePath });
      return true;
    }
    await adapter.stop(refOf(row));
    return true;
  };

  const runStop = async (
    actionId: string,
    row: SessionRow,
  ): Promise<'stopped' | 'already-stopped'> => {
    try {
      const outcome = await actions.step(actionId, 'stop', async () => {
        // The state word is read inside the step, so a resumed stop sees the same answer.
        if (getSessionState(db, row.id)?.word === 'stopped') return 'already-stopped';
        await stopProcess(row);
        return 'stopped';
      });
      const result = outcome === 'already-stopped' ? 'already-stopped' : 'stopped';
      actions.finish(actionId, result);
      return result;
    } catch (error) {
      const text = message(error);
      if (actions.get(actionId)?.status === 'pending') actions.fail(actionId, text);
      throw new HttpError(409, text);
    }
  };

  const stop = (sessionId: string) =>
    serialize(`session:${sessionId}`, async () => {
      const row = findSession(sessionId);
      if (pendingFor(sessionId)) throw new HttpError(409, STILL_STARTING_MESSAGE);
      const params: SessionParams = { sessionId };
      return runStop(actions.begin('session.stop', params).id, row);
    });

  /**
   * True once a `session.started` event is logged, or once the start's `worktree` step
   * finished (the add completed, so a lock on it now is the user's). A Claude session id
   * alone (from a poll) is not a start. Only when this is false may a locked worktree be
   * repaired as a killed add.
   */
  const hasStarted = (sessionId: string): boolean =>
    sessionHasEvent(db, sessionId, 'session.started') ||
    listActionsOfKind(db, 'session.start').some(
      (record) =>
        planOf(record)?.sessionId === sessionId &&
        record.steps.some((step) => step.name === 'worktree'),
    );

  /** removeWorktree, retried while Windows still holds the folder (a PTY that just ended). */
  const removeFolder = async (
    root: string,
    path: string,
    options: Pick<worktrees.RemoveWorktreeOptions, 'started' | 'copyList' | 'deleteIgnored'>,
  ) => {
    for (let attempt = 1; ; attempt += 1) {
      const result = await git.removeWorktree(root, path, options);
      const busy = result !== 'removed' && result.refused.startsWith('Windows could not');
      if (!busy || attempt >= BUSY_RETRY_TRIES) return result;
      await sleep(BUSY_RETRY_MS);
    }
  };

  /** Removes the session's worktree through removeWorktree and its checks (never forced). */
  const removeSessionFolder = async (
    row: SessionRow,
    deleteIgnored: { digest: string } | null,
  ): Promise<'removed' | 'no-project'> => {
    const project = listProjects(db).find((p) => p.id === row.projectId);
    if (!project) return 'no-project';
    const result = await removeFolder(project.path, row.worktreePath, {
      started: hasStarted(row.id),
      copyList: projectConfig(row.projectId).copyList,
      deleteIgnored,
    });
    if (typeof result === 'object') {
      if (result.ignored !== undefined) throw ignoredFilesError(result.ignored);
      throw new HttpError(409, result.refused);
    }
    return result;
  };

  /**
   * After the folder: the hook token, the debug log, `session.removed` and the session files.
   * The caller ends its action, then publishes `session-removed`.
   */
  const dropSession = async (row: SessionRow): Promise<void> => {
    // The token and the debug log (spec 2.4) go with the session. Both deletes are idempotent
    // and run before session.removed: after it, a crash leaves no row that a resume could find.
    await deps.hookTokens.revoke(row.id).catch((error: unknown) => {
      log(`Could not delete the hook token of ${row.id}: ${message(error)}`);
    });
    modsBySession.delete(row.id);
    await rm(debugLogFile(paths, row.id), { force: true }).catch((error: unknown) => {
      log(`Could not delete the debug log of ${row.id}: ${message(error)}`);
    });
    const appendRemoved = (): void => {
      store.append({
        id: `session:${row.id}:removed`,
        type: 'session.removed',
        at: clock(),
        projectId: row.projectId,
        sessionId: row.id,
        payload: {},
      });
    };
    const { beforeRemove } = deps;
    if (beforeRemove === undefined) {
      appendRemoved();
    } else {
      // What closes the session's cases commits with session.removed or not at all; its side
      // effects (stream, toasts, PTY, memory) leave the process only after the commit (A2).
      const effects = store.transaction(() => {
        const removal = beforeRemove(row.id);
        appendRemoved();
        return removal;
      });
      try {
        effects.settle();
      } catch {
        // Static text only: a settle error may carry command text, which never goes to the log.
        log(`Could not settle the removal of ${row.id}`);
      }
    }
    await rm(sessionFiles(paths, row.id).dir, { recursive: true, force: true }).catch(
      (error: unknown) => {
        log(`Could not delete the session files of ${row.id}: ${message(error)}`);
      },
    );
  };

  /**
   * Ends a cancelled start: a session it made is removed like a normal remove (its worktree,
   * token, files and debug log), and its branch while it holds no commit; then the action fails
   * with START_CANCELLED.
   * When the cleanup fails, the session stays as a failed start with the reason.
   */
  const endCancelled = async (actionId: string, plan: StartPlan): Promise<SessionView> => {
    const row = getSession(db, plan.sessionId);
    if (row !== undefined) {
      try {
        const folder = await actions.step(actionId, 'cancel-worktree', () =>
          removeSessionFolder(row, null),
        );
        // The branch goes too, but only when this start's logged worktree step made it
        // (an adopted branch stays), and only while it holds nothing (deleteUnusedBranch).
        const worktreeStep = actions.get(actionId)?.steps.find((step) => step.name === 'worktree');
        const madeBranch =
          (worktreeStep?.result as { createdBranch?: unknown } | undefined)?.createdBranch === true;
        const project = listProjects(db).find((entry) => entry.id === row.projectId);
        if (folder === 'removed' && madeBranch && project !== undefined) {
          await actions.step(actionId, 'cancel-branch', () =>
            git.deleteUnusedBranch(project.path, row.branch).catch((error: unknown) => {
              log(`Could not delete the branch of ${row.id}: ${message(error)}`);
              return 'kept' as const;
            }),
          );
        }
        await dropSession(row);
      } catch (error) {
        const text = `${START_CANCELLED} ${message(error)}`;
        actions.fail(actionId, text);
        tracker.onStartFailed(plan.sessionId, text);
        return view(plan.sessionId);
      }
    }
    actions.fail(actionId, START_CANCELLED);
    if (row !== undefined) deps.publish({ v: 1, kind: 'session-removed', sessionId: row.id });
    throw new HttpError(409, START_CANCELLED);
  };

  const runRemove = async (actionId: string, row: SessionRow): Promise<void> => {
    try {
      const word = getSessionState(db, row.id)?.word;
      await actions.step(actionId, 'stop', async () => {
        if (word === 'stopped') return 'skipped';
        try {
          if (!(await stopProcess(row))) return 'skipped';
        } catch (error) {
          // A failed session may have no process left to stop.
          if (word !== 'failed') throw error;
        }
        return 'stopped';
      });
      // The attached PTY runs in the worktree; end it before the folder goes.
      await terminals.closeSession(row.id);
      // Read from the log, so a resumed remove keeps the list the user confirmed.
      const params = actions.get(actionId)?.params as RemoveParams | undefined;
      // A resumed remove skips checkRemovable; removeWorktree checks the lock and the ignored
      // files again.
      await actions.step(actionId, 'worktree', () =>
        removeSessionFolder(row, params?.deleteIgnored ?? null),
      );
      await dropSession(row);
      actions.finish(actionId, null);
      deps.publish({ v: 1, kind: 'session-removed', sessionId: row.id });
    } catch (error) {
      const text = message(error);
      if (actions.get(actionId)?.status === 'pending') actions.fail(actionId, text);
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, text);
    }
  };

  // `confirm: true` is checked by the route schema and logged with the action.
  const remove = (
    sessionId: string,
    confirm: true,
    deleteIgnored: { digest: string } | null = null,
  ) =>
    serialize(`session:${sessionId}`, async () => {
      const row = findSession(sessionId);
      if (pendingFor(sessionId)) throw new HttpError(409, STILL_STARTING_MESSAGE);
      // One read-only check before anything is stopped, so a refusal keeps the session
      // running and a stuck or half-made worktree reaches its repair in runRemove.
      // Without a project row there is nothing to check: runRemove then never reaches the
      // folder delete, it only drops the session.
      const project = listProjects(db).find((p) => p.id === row.projectId);
      if (project) {
        const check = await git.checkRemovable(project.path, row.worktreePath, {
          copyList: projectConfig(row.projectId).copyList,
          started: hasStarted(row.id),
        });
        switch (check.kind) {
          case 'ok':
          case 'resume-marked':
          case 'never-started':
            break;
          case 'refused':
            throw new HttpError(409, check.message);
          case 'ignored':
            // A list the user confirmed goes on; any other list answers a fresh 409.
            if (deleteIgnored?.digest !== check.digest) throw ignoredFilesError(check);
            break;
        }
      }
      const params: RemoveParams = { sessionId, confirm, deleteIgnored };
      await runRemove(actions.begin('session.remove', params).id, row);
    });

  let vscode: Promise<boolean> | null = null;
  const vscodeAvailable = (): Promise<boolean> => {
    vscode ??= (deps.whereCode ?? whereCode)().catch(() => false);
    return vscode;
  };

  const reveal = async (sessionId: string, target: RevealTarget): Promise<void> => {
    const row = findSession(sessionId);
    if (target === 'explorer') {
      const error = await deps.shell.openPath(row.worktreePath);
      if (error !== '') throw new HttpError(409, error);
      return;
    }
    if (!(await vscodeAvailable())) throw new HttpError(409, 'VS Code was not found.');
    await deps.shell.openExternal(vscodeFileUrl(row.worktreePath));
  };

  const rewriteSessionFiles = async (): Promise<void> => {
    for (const row of listSessions(db)) {
      try {
        // Every session is written here, so a rules change needs no second write.
        const rules =
          rulesByProject.get(row.projectId) ??
          (await inProjectQueue(row.projectId, () => fetchRules(row.projectId))).rules;
        // Rewritten now, so a resume may use the files.
        await writeFilesOf(row, await rewritePrep(row, rules));
      } catch (error) {
        // Old files stay behind; the resume gate refuses this session.
        rewriteFailed.add(row.id);
        log(`Could not rewrite the session files of ${row.id}: ${message(error)}`);
      }
    }
  };

  const refreshRules = async (projectId: string): Promise<void> => {
    await loadRules(projectId, null);
  };

  const rewriteProject = (projectId: string): Promise<void> =>
    inProjectQueue(projectId, async () => {
      let rules = rulesByProject.get(projectId);
      if (rules === undefined) {
        // Never the defaults in place of the project's own rules: no load, no rewrite.
        try {
          rules = (await fetchRules(projectId)).rules;
        } catch (error) {
          log(`Could not load the rules of project ${projectId}: ${message(error)}`);
          for (const row of listSessions(db)) {
            if (row.projectId === projectId) rewriteFailed.add(row.id);
          }
          return;
        }
      }
      await rewriteRunning(projectId, rules, null);
    });

  const write = async (sessionId: string, text: string, stillMay: () => boolean): Promise<void> => {
    const ref = refOf(findSession(sessionId));
    // An open terminal is reused; otherwise the adapter attaches one (spec 1.5).
    const terminalId = await terminals.openForSession(sessionId, ref, DELIVERY_TERMINAL_SIZE);
    const handle = terminals.get(terminalId);
    if (!handle) throw new Error('The session terminal ended.');
    await handle.ready;
    // The attach above can take a while: the caller checks again right before the keys go out.
    if (!stillMay()) throw new Error('The session is not ready to type.');
    handle.write(text);
  };

  const resumeOne = async (record: ActionRecord): Promise<void> => {
    switch (record.kind) {
      case 'session.start': {
        // start() gives up on a start that was already interrupted twice.
        await startAction(record.id, null);
        return;
      }
      case 'session.open': {
        // A resume cut off by a crash: the user opens the session again; the poll decides.
        const { sessionId } = record.params as SessionParams;
        actions.fail(record.id, 'Open was interrupted');
        tracker.clearStarting(sessionId);
        return;
      }
      case 'session.stop':
      case 'session.remove': {
        const { sessionId } = record.params as SessionParams;
        const row = getSession(db, sessionId);
        if (!row) {
          actions.finish(record.id, null);
          return;
        }
        await serialize(`session:${sessionId}`, async () => {
          actions.begin(record.kind, record.params, record.id);
          if (record.kind === 'session.stop') await runStop(record.id, row);
          else await runRemove(record.id, row);
        });
        return;
      }
      default:
        return;
    }
  };

  const resumePending = async (): Promise<void> => {
    for (const record of actions.pending()) {
      if (!record.kind.startsWith('session.')) continue;
      try {
        await resumeOne(record);
      } catch (error) {
        log(`Could not continue ${record.kind} ${record.id}: ${message(error)}`);
      }
    }
    // A start flag that no pending action backs (for example a crash right after a give-up).
    for (const row of listSessions(db)) {
      if (getSessionState(db, row.id)?.starting && !pendingFor(row.id)) {
        tracker.clearStarting(row.id);
      }
    }
  };

  return {
    start,
    open,
    stop,
    remove,
    reveal,
    vscodeAvailable,
    rewriteSessionFiles,
    refreshRules,
    rewriteProject,
    write,
    resumePending,
    cancelStart,
  };
}
