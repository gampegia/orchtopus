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
import { rm } from 'node:fs/promises';
// Task 20c: the home folder for the session files.
import { homedir } from 'node:os';
// Task 20c: `dirname` gives the Claude Code config folder from its settings path.
import { dirname, win32 } from 'node:path';
import {
  STILL_STARTING_MESSAGE,
  type AppStatus,
  type SessionMode,
  type SessionView,
  type StreamMessage,
} from '../../shared/api-types';
import { MIN_CLAUDE_VERSION } from '../../shared/claude-version';
import { sha256Hex } from '../../shared/hash';
import { validateTaskName } from '../../shared/task-name';
import type { AgentAdapter, SessionRef, TerminalSize } from '../adapter/agent-adapter';
import type { TerminalRegistry } from '../adapter/terminals';
import type { HookTokens } from '../api/hook-tokens';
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
// Task 20c: resolve git the way the git runner does.
import { findGitOnPath } from '../git/git';
// Task 20c: the version floor before every resume.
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
  git?: Partial<GitOps>;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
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
   * Writes the settings and system prompt file of every stored session again (app start) and
   * reads their hook tokens back, issuing the missing ones.
   */
  rewriteSessionFiles(): Promise<void>;
  /** Continues or ends the session actions a crash left pending (restart sequence). */
  resumePending(): Promise<void>;
}

// Task 20c: the absolute git the app runs (git.ts lookup). On Windows never '' or a bare name;
// other platforms keep git.ts's bare 'git' (Orchtopus targets Windows).
function requireGitExe(): string {
  if (process.platform !== 'win32') return 'git';
  const git = findGitOnPath(process.env['PATH'] ?? '');
  if (git === null) throw new Error('Git was not found on PATH; sessions need it.');
  return git;
}

// Task 20c: the resume gate's reason when this app run could not rewrite the session files.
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
export const INTERRUPTED_TWICE = 'Start was interrupted twice';
const STOPPED_MESSAGE = 'This session is stopped. Press Resume to start it again.';
const NEVER_STARTED = 'This session never started; remove it and start again';
const OTHER_KIND = 'This request id was already used for another action.';
export const FIRST_PROMPT_NOT_SENT =
  'The first prompt was not sent. Send it again in the terminal.';
const BUSY_RETRY_MS = 250;
const BUSY_RETRY_TRIES = 20;
const WHERE_TIMEOUT_MS = 5_000;

const defaultGit: GitOps = {
  checkNewWorktree: worktrees.checkNewWorktree,
  ensureWorktreesExcluded: worktrees.ensureWorktreesExcluded,
  resolveBase: worktrees.resolveBase,
  createWorktree: worktrees.createWorktree,
  copyIntoWorktree: worktrees.copyIntoWorktree,
  checkRemovable: worktrees.checkRemovable,
  removeWorktree: worktrees.removeWorktree,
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
    if (!cli.supported) {
      throw new HttpError(
        409,
        cli.found
          ? `Claude Code ${MIN_CLAUDE_VERSION} or newer is needed. Update it with: claude update`
          : 'Claude Code was not found. Install it, then restart Orchtopus.',
      );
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

  // Task 20c: sessions whose files this app run could not rewrite; the resume gate refuses them.
  const rewriteFailed = new Set<string>();

  const filesInput = (
    config: ProjectConfig,
    branch: string,
    // Task 20c: the session the files belong to (stopgap until Task 12/20 wire the M2 inputs).
    session: { sessionId: string; worktree: string; projectId: string },
  ): SessionFilesInput => ({
    launcher: deps.launcher(),
    remotes: config.remotes,
    projectName: config.name,
    denyHomeSsh: deps.denyHomeSsh ?? DEFAULT_SSH_DENY,
    instruction: deps.instruction(),
    branch,
    defaultBranch: config.defaultBranch,
    // Task 20c: real values the service has.
    sessionId: session.sessionId,
    worktree: session.worktree,
    projectId: session.projectId,
    home: homedir(),
    // Task 20c: the folder of Claude Code's user settings (CLAUDE_CONFIG_DIR aware).
    claudeConfigDir: dirname(deps.claudePaths.userSettings),
    claudeVersion: deps.cliStatus().version,
    dataDir: paths.root,
    // Task 20c: fail-closed defaults until the owning tasks pass real values.
    // The default branch is the protected branch of spec 3 (push-protected-branch).
    protectedBranches: [config.defaultBranch],
    // The git the app itself runs; no git means no session (the worktree needs it).
    gitExe: requireGitExe(),
    // No "always allow" rules and no admitted deciding mods: the guard refuses every one.
    projectAllowRules: [],
    allowedMods: [],
    disabledPluginIds: [],
    // Every built-in rule at its default, nothing disabled, no regenerable-folder exemption.
    ruleSettings: { disabled: [], enabled: [], exemptRegenerable: false },
    projectRules: [],
  });

  /** Newest background entry in a folder, from the agents list. */
  const newestIn = (entries: readonly AgentEntry[], cwd: string): AgentEntry | undefined =>
    filterByCwd(entries, cwd)
      .filter((e) => e.kind === 'background' && e.sessionId !== null)
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];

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
      // Logged before git worktree add runs; the session shows "Starting" from here on.
      sessionCreated(p, input);
      created = true;
      tracker.onStartBegun(p.sessionId);
      await actions.step(actionId, 'worktree', () =>
        git.createWorktree({ root: p.root, task: p.task, branch: p.branch, base: base.base }),
      );
      const config = projectConfig(p.projectId);
      const copy = await actions.step(actionId, 'copy', () =>
        git.copyIntoWorktree(p.root, p.worktree, config.copyList),
      );
      // The copy list or a tracked link may have put a link where .claude belongs.
      await actions.step(actionId, 'dot-claude', async () => {
        const problem = await checkDotClaudeFolder(p.worktree, 'worktree');
        if (problem !== null) throw new Error(problem);
        return true;
      });
      // Not a logged step: the token must never reach the log. A resumed start issues a new one,
      // which the helper reads from the file at its next call.
      await deps.hookTokens.issue(p.sessionId);
      const files = await actions.step(actionId, 'files', () =>
        writeSessionFiles(
          paths,
          // Task 20c: pass the session ids.
          filesInput(config, p.branch, {
            sessionId: p.sessionId,
            worktree: p.worktree,
            projectId: p.projectId,
          }),
        ),
      );
      // A crash between claude --bg and its log entry: the session is found by its folder and
      // adopted, so a resume never starts a second one. Checked once per attempt.
      const attempt = actions.get(actionId)?.attempts ?? 1;
      const found = await actions.step(actionId, `takeover-check-${String(attempt)}`, async () => {
        let entries: AgentEntry[];
        try {
          entries = await adapter.list();
        } catch (error) {
          if (attempt > 1) {
            throw new Error('Claude Code is not reachable. Try again.', { cause: error });
          }
          log(`Agents list before the start failed: ${message(error)}`);
          return null;
        }
        const entry = newestIn(entries, p.worktree);
        if (entry?.sessionId == null) return null;
        return {
          claudeSessionId: entry.sessionId,
          shortId: entry.id,
          processStartedAt: new Date(entry.startedAt ?? now()).toISOString(),
          adopted: true,
        } satisfies StartedIds;
      });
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
        if (existing.attempts >= MAX_START_ATTEMPTS) {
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

  const start = (input: StartSessionInput, actionId: string = input.requestId) =>
    startAction(actionId, input);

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
      // Task 20c: the resume gate (fix round 1, F6): the version floor, and current files.
      await gateClaudeVersion(() => Promise.resolve(deps.cliStatus().version));
      if (rewriteFailed.has(row.id)) throw new Error(REWRITE_FAILED_MESSAGE);
      const resumed = await actions.step(actionId, 'resume', async () => {
        const spawnedAt = now();
        await adapter.resume(ref);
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
      const project = listProjects(db).find((p) => p.id === row.projectId);
      // Read from the log, so a resumed remove keeps the list the user confirmed.
      const params = actions.get(actionId)?.params as RemoveParams | undefined;
      await actions.step(actionId, 'worktree', async () => {
        if (!project) return 'no-project';
        // A resumed remove skips checkRemovable; removeWorktree checks the lock and the
        // ignored files again.
        const result = await removeFolder(project.path, row.worktreePath, {
          started: hasStarted(row.id),
          copyList: projectConfig(row.projectId).copyList,
          deleteIgnored: params?.deleteIgnored ?? null,
        });
        if (typeof result === 'object') {
          if (result.ignored !== undefined) throw ignoredFilesError(result.ignored);
          throw new HttpError(409, result.refused);
        }
        return result;
      });
      // The token and the debug log (spec 2.4) go with the session. Both deletes are idempotent
      // and run before session.removed: after it, a crash leaves no row that a resume could find.
      await deps.hookTokens.revoke(row.id).catch((error: unknown) => {
        log(`Could not delete the hook token of ${row.id}: ${message(error)}`);
      });
      await rm(debugLogFile(paths, row.id), { force: true }).catch((error: unknown) => {
        log(`Could not delete the debug log of ${row.id}: ${message(error)}`);
      });
      store.append({
        id: `session:${row.id}:removed`,
        type: 'session.removed',
        at: clock(),
        projectId: row.projectId,
        sessionId: row.id,
        payload: {},
      });
      await rm(sessionFiles(paths, row.id).dir, { recursive: true, force: true }).catch(
        (error: unknown) => {
          log(`Could not delete the session files of ${row.id}: ${message(error)}`);
        },
      );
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
    const { failed } = await deps.hookTokens.load(listSessions(db).map((row) => row.id));
    if (failed.length > 0) log(`Could not load the hook tokens of: ${failed.join(', ')}`);
    for (const row of listSessions(db)) {
      try {
        await writeSessionFiles(
          paths,
          // Task 20c: pass the session ids.
          filesInput(projectConfig(row.projectId), row.branch, {
            sessionId: row.id,
            worktree: row.worktreePath,
            projectId: row.projectId,
          }),
        );
        // Task 20c: rewritten now, so a resume may use the files.
        rewriteFailed.delete(row.id);
      } catch (error) {
        // Task 20c: old files stay behind; the resume gate refuses this session.
        rewriteFailed.add(row.id);
        log(`Could not rewrite the session files of ${row.id}: ${message(error)}`);
      }
    }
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
    resumePending,
  };
}
