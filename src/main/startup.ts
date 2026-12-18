// The restart sequence (spec sections 5.1, 5.2 and 9; plan Task 20c). On every start, before the
// UI shows sessions: the secret folder is checked first (before the store, so the pre-migration
// backup lands in a restricted folder a recreate cannot delete), then the store, the decision
// keys, the hook files and the guard, the hook tokens, the spool and the parked records, the
// session files (rebuilt with the current rules), the local API, one agents poll, the pending
// actions and a last import. Only then is the snapshot `ready`. After ready: the cases of the
// last run rejoin (REJOIN_S counts from here), the pre-scrub backups go, old toasts are cleared
// and the guard folder is watched.
import { access, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppSnapshot } from '../shared/api-types';
import { initialClientState } from '../shared/client-state';
import type { CaseState } from '../shared/cases';
import type { AgentAdapter } from './adapter/agent-adapter';
import { AdapterError, StartError } from './adapter/agent-adapter';
import type { PtySpawn } from './adapter/attach-terminal';
import { createBackgroundAdapter } from './adapter/background-adapter';
import {
  createTerminalRegistry,
  createTerminalStreamHandler,
  type TerminalRegistry,
} from './adapter/terminals';
import type { AclTools } from './api/acl';
import { createAuditWriter } from './api/audit';
import { createHookTokens } from './api/hook-tokens';
import { createCaseRoutes } from './api/routes/cases';
import { createCoreRoutes } from './api/routes/core';
import { createDetectorRoutes } from './api/routes/detector';
import { createHookRoutes, setEnvelopeListener } from './api/routes/hooks';
import { createNotificationRoutes } from './api/routes/notifications';
import { createProjectRoutes } from './api/routes/projects';
import { createSessionRoutes } from './api/routes/sessions';
import { createKeystrokeClock, createTerminalRoutes } from './api/routes/terminals';
import { prepareSecretFolder } from './api/secret-folder';
import { startApiServer, type ApiServer } from './api/server';
import { removeLegacyTokenFile } from './api/token-file';
import { createUiToken } from './api/ui-token';
import { createAppContext, type AppContext } from './app-context';
import { loadBuildingBlock, WORKFLOW_INSTRUCTION } from './base-setup/building-blocks';
import { readManagedPolicy } from './base-setup/fallback-c';
import { hookInvocation } from './base-setup/settings';
import { createValidateCache } from './base-setup/validate-cache';
import { createCaseService } from './cases/case-service';
import { createDecisionKeys } from './cases/decision-keys';
import { createPtyDelivery } from './cases/pty-delivery';
import { hasLivePrompt } from './cases/case-service-helpers';
import { createRuleStore } from './cases/rules';
import { createCaseSignals } from './cases/signals';
import type { CaseService, CaseServiceDeps, PtyDelivery, RuleStore } from './cases/types';
import { AgentsListError } from './claude/agents';
import type { ClaudeConfigPaths } from './claude/claude-home';
import { parseClaudeVersion, readClaudeVersion, runClaude, type ClaudeCommand } from './claude/cli';
import { createAppDetector } from './danger/app-detector';
import type { DataPaths } from './data-folder';
import { writeBundle } from './guard/install';
import { readGuardBundle, relKey, type BinFiles, type GuardBundle } from './guard/manifest';
import { createIntegrityNoticeSink } from './guard/notice-sink';
import { nodeWatch, watchIntegrity, type IntegrityWatch, type WatchFn } from './guard/watch';
import { installHookFiles, type HookFileSource } from './hooks/install';
import { resetRegistration, type RegistrationDeps, type ResetResult } from './notify/registration';
import { NOTIFY_DEFAULTS } from './notify/rules';
import { createToastRecordStore } from './notify/toast-record';
import {
  createToastService,
  type NotificationClass,
  type ToastService,
} from './notify/toast-service';
import { createProjectService, type ProjectService } from './projects/project-service';
import { createAgentsPoller, type AgentsPoller } from './sessions/agents-poller';
import { connectCaseFeeds } from './sessions/case-feeds';
import { createChainWatch, type ChainWatch } from './sessions/chain-watch';
import { createPausedCounter } from './sessions/paused-counter';
import { registerPowerResume } from './sessions/power';
import {
  createSessionService,
  type SessionService,
  type ShellOps,
} from './sessions/session-service';
import { createStallTracker } from './sessions/stall-tracker';
import { createStartChecks } from './sessions/start-checks';
import type { ObservedTriple } from './sessions/state-rules';
import { POLL_INTERVAL_MS } from './sessions/timings';
import { createStateTracker, type StateTracker } from './sessions/state-tracker';
import { importSpool } from './spool/import';
import { importParkedDir } from './spool/parked';
import { tryStartupStep } from './startup-step';
import { createActionRunner, type ActionRunner } from './store/actions';
import { deleteScrubBackup } from './store/backup';
import { openStore, type Store } from './store/event-log';
import { getCase, getSession, getSessionState, listSessions } from './store/projections';

/** The steps in the order they run; `onStep` is called after each one. */
export const STARTUP_STEPS = [
  'secret-folder',
  'store',
  'decision-keys',
  'hook-files',
  'guard',
  'hook-tokens',
  'spool',
  'session-files',
  'api',
  'claude-version',
  'poll',
  'tick',
  'resume',
  'spool-again',
  'poller',
  'ready',
] as const;

export type StartupStep = (typeof STARTUP_STEPS)[number];

/** O: how often the case sweep, the signal and stall clocks and the chain check run. */
export const CASE_TICK_MS = 1000;
/** O: one `claude plugin ...` or `claude auth status` call of the fallback C detection. */
const CLAUDE_QUERY_TIMEOUT_MS = 15_000;
const FINAL_STATES: ReadonlySet<CaseState> = new Set<CaseState>(['decided', 'closed-elsewhere']);
const NO_REGISTRATION: ResetResult = {
  ok: false,
  reason: 'Notifications are not set up in this run of Orchtopus.',
};

/** A failed start: `step` is the step that was running (the one after the last that finished). */
export class StartupError extends Error {
  constructor(
    readonly step: StartupStep,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'StartupError';
  }
}

/** What a failed start must close again; filled as the sequence goes. */
interface StartupProgress {
  last: StartupStep | null;
  store: Store | null;
  api: ApiServer | null;
  poller: AgentsPoller | null;
  terminals: TerminalRegistry | null;
}

function stepAfter(last: StartupStep | null): StartupStep {
  const next = last === null ? 0 : STARTUP_STEPS.indexOf(last) + 1;
  return STARTUP_STEPS[Math.min(next, STARTUP_STEPS.length - 1)] ?? 'secret-folder';
}

/** Best effort: every part is closed even when an earlier one fails. */
async function closeAfterFailure(progress: StartupProgress): Promise<void> {
  progress.poller?.stop();
  setEnvelopeListener(null);
  const attempt = async (close: () => unknown): Promise<void> => {
    try {
      await close();
    } catch {
      // The start failure is the error that matters.
    }
  };
  await attempt(() => progress.terminals?.closeAll());
  await attempt(() => progress.api?.close());
  await attempt(() => progress.store?.close());
}

export interface StartupDeps {
  paths: DataPaths;
  hookSource: HookFileSource;
  /** The folder of the built guard (`register.mjs`, `npm run build:guard`). */
  guardBuildDir: string;
  /** The claude command, or null when none was found. */
  claude: ClaudeCommand | null;
  /** Folder of the shipped building blocks (buildingBlocksDir). */
  buildingBlocksDir: string;
  claudePaths: ClaudeConfigPaths;
  env: Readonly<Record<string, string | undefined>>;
  appVersion: string;
  allowedOrigins: readonly string[];
  preferredPort: number;
  shell: ShellOps;
  log: (message: string) => void;
  whereCode?: () => Promise<boolean>;
  now?: () => number;
  pollIntervalMs?: number;
  /** The case tick (CASE_TICK_MS). */
  caseTickMs?: number;
  /** Replaces the background adapter (tests). */
  adapter?: AgentAdapter;
  spawnPty?: PtySpawn;
  /** Replaces openStore (tests). */
  openStore?: (file: string, options?: { backupDir?: string }) => Store;
  /** Replaces icacls for the secret folder (tests). */
  aclTools?: AclTools;
  /** Which managed Claude Code policy files exist; default: the Program Files paths. */
  managedPolicy?: () => Promise<{ managedSettings: boolean; managedMcp: boolean }>;
  /** Replaces fs.watch for the guard folder watch (tests). */
  watch?: WatchFn;
  /** Electron's Notification class and the app's windows; without them no toast is shown. */
  notifications?: { Notification: NotificationClass; windows: () => { focused: boolean }[] };
  /** Electron's powerMonitor: a resume restarts the stall clocks. */
  powerMonitor?: { on(event: 'resume', fn: () => void): unknown };
  /** What the notification reset needs; without it the reset route says it is not set up. */
  registration?: Omit<RegistrationDeps, 'closeToasts' | 'markReset'>;
  /** Called once the API listens, before the rest of the sequence (IPC, the window). */
  onApiReady?: (api: ApiServer) => void;
  onStep?: (step: StartupStep, app: { snapshot: () => AppSnapshot }) => void;
}

export interface RunningApp {
  ctx: AppContext;
  store: Store;
  actions: ActionRunner;
  api: ApiServer;
  tracker: StateTracker;
  poller: AgentsPoller;
  terminals: TerminalRegistry;
  projects: ProjectService;
  sessions: SessionService;
  cases: CaseService;
  rules: RuleStore;
  chains: ChainWatch;
  /** The PTY delivery the case service types decisions with (spec 1.5). */
  pty: PtyDelivery;
  /** Settles once the after-ready parts ran (rejoin, backup scrub, toast hygiene, watch). */
  afterReady: Promise<void>;
  /** Stops polling, ends the app's PTYs (sessions keep running), closes the API and the store. */
  close: () => Promise<void>;
}

const NOT_FOUND = 'Claude Code was not found.';

/** An adapter for a machine without claude: every call fails, so polls keep the last state. */
function missingClaudeAdapter(): AgentAdapter {
  return {
    start: () => Promise.reject(new StartError(NOT_FOUND)),
    list: () => Promise.reject(new AgentsListError('spawn', NOT_FOUND)),
    resume: () => Promise.reject(new AdapterError(NOT_FOUND)),
    stop: () => Promise.reject(new AdapterError(NOT_FOUND)),
    attach: () => Promise.reject(new AdapterError(NOT_FOUND)),
    openPlain: () => Promise.reject(new AdapterError(NOT_FOUND)),
  };
}

/** The installed launcher, helper and helper wasm files, as the guard manifest covers them. */
async function readBinFiles(paths: DataPaths): Promise<BinFiles> {
  const files: Record<string, Buffer> = {};
  for (const file of [
    paths.launcher,
    paths.helper,
    join(paths.binDir, 'web-tree-sitter.wasm'),
    join(paths.binDir, 'tree-sitter-powershell.wasm'),
  ]) {
    files[relKey(paths, file)] = await readFile(file);
  }
  return files;
}

/** Stdout of `claude <args>` in `cwd`; a failed or timed-out run throws. */
function claudeQuery(cmd: ClaudeCommand | null) {
  return async (args: readonly string[], cwd: string): Promise<string> => {
    if (cmd === null) throw new Error(NOT_FOUND);
    const res = await runClaude(cmd, args, { cwd, timeoutMs: CLAUDE_QUERY_TIMEOUT_MS });
    if (res.code !== 0) throw new Error(`claude ${args[0] ?? ''} failed`);
    return res.stdout;
  };
}

/** The default managed-policy check: the files in Program Files (fallback-c.ts cites the docs). */
function programFilesPolicy(env: Readonly<Record<string, string | undefined>>) {
  return () =>
    readManagedPolicy(
      (path) =>
        access(path).then(
          () => true,
          (error: unknown) => {
            // Any other failure counts as present (readManagedPolicy): fail closed.
            if ((error as { code?: unknown } | null)?.code === 'ENOENT') return false;
            throw error;
          },
        ),
      env['ProgramFiles'] ?? 'C:\\Program Files',
    );
}

export async function runStartup(deps: StartupDeps): Promise<RunningApp> {
  const progress: StartupProgress = {
    last: null,
    store: null,
    api: null,
    poller: null,
    terminals: null,
  };
  try {
    return await runSequence(deps, progress);
  } catch (error: unknown) {
    await closeAfterFailure(progress);
    throw new StartupError(stepAfter(progress.last), error);
  }
}

async function runSequence(deps: StartupDeps, progress: StartupProgress): Promise<RunningApp> {
  const { paths, log } = deps;
  const now = deps.now ?? Date.now;
  const clock = (): string => new Date(now()).toISOString();
  const dateClock = (): Date => new Date(now());
  let ready = false;

  // First of all: a recreate deletes everything in the folder, the store's backup included.
  const { recreated } = await prepareSecretFolder(paths.secretDir, deps.aclTools);
  // Claude Code writes each session's --debug-file here; the chain check reads it (spec 2.4).
  await mkdir(paths.debugDir, { recursive: true });
  const note = (name: StartupStep, snapshot: () => AppSnapshot): void => {
    progress.last = name;
    deps.onStep?.(name, { snapshot });
  };
  // Nothing is known before the store is open: the empty, not-ready snapshot.
  note('secret-folder', initialClientState);

  // A migration backs the old database up into secret\backup.
  const store = (deps.openStore ?? openStore)(paths.stateDb, { backupDir: paths.backupDir });
  progress.store = store;
  const ctx = createAppContext({ paths, store, log });
  const step = (name: StartupStep): void => {
    note(name, ctx.snapshot);
  };
  const actions = createActionRunner(store, clock);
  const adapter =
    deps.adapter ??
    (deps.claude === null
      ? missingClaudeAdapter()
      : createBackgroundAdapter({
          cmd: deps.claude,
          now,
          sleep: (ms) =>
            new Promise((resolve) => {
              setTimeout(resolve, ms);
            }),
          ...(deps.spawnPty === undefined ? {} : { spawnPty: deps.spawnPty }),
        }));

  // The latest agents observation per session, for the PTY delivery (spec 1.5).
  /** The last agents entry per session and when the poll that gave it ended (ms). */
  const observedBy = new Map<string, { observed: ObservedTriple | 'missing'; at: number }>();
  // Late-bound: the tracker exists before the case parts it feeds.
  const observers: ((sessionId: string, observed: ObservedTriple | 'missing') => void)[] = [];
  const tracker = createStateTracker({
    store,
    publish: ctx.publish,
    now,
    setStatus: ctx.setStatus,
    sessionView: ctx.sessionView,
    onObserved: (sessionId, observed, polledAt) => {
      observedBy.set(sessionId, { observed, at: polledAt });
      for (const observer of observers) observer(sessionId, observed);
    },
  });
  // Terminal id -> session, for the keystroke clock.
  const terminalSessions = new Map<string, string>();
  const terminals = createTerminalRegistry(adapter, {
    onStatus: (sessionId, state) => {
      if (state.id !== null) terminalSessions.set(state.id, sessionId);
      ctx.setTerminal(sessionId, state);
    },
  });
  progress.terminals = terminals;
  const keystrokes = createKeystrokeClock({
    now,
    sessionOf: (terminalId) => terminalSessions.get(terminalId) ?? null,
  });
  const projects = createProjectService({
    paths,
    store,
    actions,
    clock,
    cliStatus: () => ctx.snapshot().status.cli,
    claudePaths: deps.claudePaths,
    env: deps.env,
    publish: ctx.publish,
    log,
  });
  const hookTokens = createHookTokens({ paths });
  const poller = createAgentsPoller({
    list: () => adapter.list(),
    tracker,
    intervalMs: deps.pollIntervalMs ?? POLL_INTERVAL_MS,
    now,
  });
  progress.poller = poller;
  // Hook envelopes update the session state at once.
  setEnvelopeListener(tracker.onEnvelope);
  step('store');

  // The answers, verdicts and hello are signed with keys made new on every start; only the
  // public key is written (bin\decision-key.pub).
  await mkdir(paths.binDir, { recursive: true });
  const keys = await createDecisionKeys({ paths });
  step('decision-keys');

  // Hooks of running sessions call the launcher in bin\; a failure keeps the old one.
  await tryStartupStep('Hook file install', () => installHookFiles(paths, deps.hookSource), log);
  step('hook-files');

  // The guard bundle: the guard files, the launcher, the helper, its wasm and the public key.
  // A failed install does not stop the app; every session start is refused until a restart.
  const bundle: GuardBundle | null = await tryStartupStep(
    'Guard install',
    async () => {
      const read = await readGuardBundle(
        paths,
        deps.buildingBlocksDir,
        deps.guardBuildDir,
        keys.publicKeyPem,
        await readBinFiles(paths),
      );
      await writeBundle(paths, read);
      return read;
    },
    log,
  );
  step('guard');

  const audit = createAuditWriter({ store, clock, log });
  const integrityNotice = createIntegrityNoticeSink({
    store,
    publish: ctx.publish,
    clock: dateClock,
  });
  const detector = createAppDetector({ paths, store });
  // Late-bound: the rule store and the session service need each other only at run time.
  const late: { sessions: SessionService | null } = { sessions: null };
  const baseRules = createRuleStore({
    store,
    clock: dateClock,
    checkRule: (ruleText, ruleCtx) => detector.checkRule(ruleText, ruleCtx),
  });
  const rules: RuleStore = {
    ...baseRules,
    add: (projectId, ruleText, caseId) => {
      const row = baseRules.add(projectId, ruleText, caseId);
      // A new "always allow" rule reaches the settings of the project's running sessions.
      void late.sessions?.rewriteProject(projectId).catch((error: unknown) => {
        log(
          `Could not rewrite the session files: ${error instanceof Error ? error.message : 'error'}`,
        );
      });
      return row;
    },
  };
  const chains = createChainWatch({
    paths,
    sessions: () =>
      listSessions(store.db).map((row) => ({
        id: row.id,
        word: getSessionState(store.db, row.id)?.word ?? null,
      })),
    stop: (sessionId) => late.sessions?.stop(sessionId) ?? Promise.resolve(),
    setModsNotice: ctx.setModsNotice,
    log,
  });
  // Filled once the case service exists: a resume ends the old process's releases (1.5).
  const resumed: { onResumed: (sessionId: string) => void } = { onResumed: () => undefined };
  const removed: { onRemoved: (sessionId: string) => void } = { onRemoved: () => undefined };
  const sessions = createSessionService({
    paths,
    store,
    actions,
    adapter,
    terminals,
    tracker,
    rememberStart: (projectId, lastStart) => projects.rememberStart(projectId, lastStart),
    clock,
    now,
    instruction: () => loadBuildingBlock(deps.buildingBlocksDir, WORKFLOW_INSTRUCTION),
    launcher: () => hookInvocation(paths),
    cliStatus: () => ctx.snapshot().status.cli,
    claudePaths: deps.claudePaths,
    publish: (message) => {
      ctx.publish(message);
      // A removed session's stall and pause clocks go with it.
      if (message.kind === 'session-removed') removed.onRemoved(message.sessionId);
    },
    sessionView: ctx.sessionView,
    shell: deps.shell,
    hookTokens,
    checks: createStartChecks({
      paths,
      bundle: () => bundle,
      emit: integrityNotice,
      claude: claudeQuery(deps.claude),
      // One cache for the app's lifetime; each pass reads the version fresh (F1).
      validate: createValidateCache({
        run: (installPath, cwd) =>
          claudeQuery(deps.claude)(['plugin', 'validate', installPath, '--json'], cwd),
      }),
      cliVersion: async (cwd) =>
        parseClaudeVersion(await claudeQuery(deps.claude)(['--version'], cwd)),
      managedPolicy: deps.managedPolicy ?? programFilesPolicy(deps.env),
      detector,
      rules,
      chains,
      setModsNotice: ctx.setModsNotice,
      onResumed: (sessionId) => {
        resumed.onResumed(sessionId);
      },
    }),
    ...(deps.whereCode === undefined ? {} : { whereCode: deps.whereCode }),
    log,
  });
  late.sessions = sessions;

  // The app's classify answers only after a changed rules file reached every running session's
  // context.json, so the helper and the app judge with the same rules (Task 8).
  const classify: CaseServiceDeps['classify'] = async (input) => {
    await sessions.refreshRules(input.projectId);
    return detector.classify(input);
  };
  const pty = createPtyDelivery({
    now,
    observed: (sessionId) => observedBy.get(sessionId)?.observed ?? 'unknown',
    observedAt: (sessionId) => observedBy.get(sessionId)?.at ?? null,
    lastKeystroke: (sessionId) => keystrokes.lastKeystroke(sessionId),
    livePrompt: (sessionId) => hasLivePrompt(store.db, sessionId),
    write: (sessionId, text, stillMay) => sessions.write(sessionId, text, stillMay),
  });
  const cases = createCaseService({
    store,
    keys,
    clock: dateClock,
    classify,
    computeBlast: (input) => detector.blast(input),
    pty,
    rules,
    ready: () => ready,
    publish: ctx.publish,
    audit,
  });
  ctx.attachCases(cases);
  resumed.onResumed = (sessionId) => {
    cases.onSessionResumed(sessionId);
  };
  const signals = createCaseSignals({ cases, db: store.db, now });
  const stall = createStallTracker({ cases, now, log });
  const paused = createPausedCounter({ cases, now, log });
  removed.onRemoved = (sessionId) => {
    stall.forget(sessionId);
    paused.forget(sessionId);
    observedBy.delete(sessionId);
  };
  observers.push((sessionId, observed) => {
    // Only a session that has started can be gone; one still starting is not missing yet (5c).
    if (getSession(store.db, sessionId)?.claudeSessionId == null) return;
    signals.onObserved(sessionId, observed);
    stall.onObserved(sessionId, observed);
  });

  const toasts: ToastService | null =
    deps.notifications === undefined
      ? null
      : createToastService({
          Notification: deps.notifications.Notification,
          store: createToastRecordStore(paths.toastRecordFile),
          windows: deps.notifications.windows,
          enabled: (kind) => NOTIFY_DEFAULTS[kind],
          urgentForDanger: false,
          log,
          env: deps.env,
        });
  const toasted = new Set<string>();
  cases.onChange((view) => {
    if (toasts === null) return;
    if (view.state === 'open' && !toasted.has(view.id)) {
      toasted.add(view.id);
      // A case rebuilt or imported before ready is history: it never toasts.
      toasts.onCaseOpened({ id: view.id, kind: view.kind, projectId: view.projectId, live: ready });
    } else if (FINAL_STATES.has(view.state)) {
      toasts.onCaseFinal(view.id);
    }
  });

  const loadTokens = async (): Promise<void> => {
    const ids = [...new Set(ctx.snapshot().sessions.map((s) => s.id))];
    // A recreated folder lost every token file: every session gets a new token.
    const { failed } = recreated ? await hookTokens.rewriteAll(ids) : await hookTokens.load(ids);
    if (failed.length > 0) log(`Could not load the hook tokens of: ${failed.join(', ')}`);
  };
  await loadTokens();
  step('hook-tokens');

  let damaged = 0;
  const importOnce = async (): Promise<void> => {
    // A spool that cannot be imported now (locked file) waits for the next import.
    const result = await tryStartupStep('Spool import', () => importSpool(store, paths), log);
    if (result !== null && result.damaged > 0) {
      damaged += result.damaged;
      log(`Spool import kept ${String(result.damaged)} damaged lines`);
      ctx.setStatus({ spoolDamaged: damaged });
    }
    // Guard denials while the app was down: each record becomes a parked case (spec 2.3).
    await tryStartupStep('Parked import', () => importParkedDir(cases, paths), log);
  };
  await importOnce();
  step('spool');

  // Rebuilt with the rules and mods of now, so a resume never uses stale files.
  await sessions.rewriteSessionFiles();
  step('session-files');

  // The M1 api-token goes once; a failure is logged (never the content) and not fatal.
  await removeLegacyTokenFile(paths.tokenFile).catch((error: unknown) => {
    const code = (error as { code?: unknown } | null)?.code;
    log(`Could not delete the M1 api-token file (${typeof code === 'string' ? code : 'error'})`);
  });
  const api = await startApiServer({
    paths,
    preferredPort: deps.preferredPort,
    allowedOrigins: deps.allowedOrigins,
    routes: {
      ...createCoreRoutes({ appVersion: deps.appVersion, snapshot: ctx.snapshot }),
      ...createHookRoutes({ store, log, audit, signals, stall, paused }),
      ...createCaseRoutes({
        cases,
        store,
        keys,
        clock: dateClock,
        audit,
        detector: { classify, rulesVersion: (projectId) => detector.rulesVersion(projectId) },
      }),
      ...createDetectorRoutes({ store, cases, detector, sessions, clock: dateClock }),
      ...createNotificationRoutes({
        reset: () =>
          deps.registration === undefined
            ? Promise.resolve(NO_REGISTRATION)
            : resetRegistration({
                ...deps.registration,
                closeToasts: () => toasts?.closeAll(),
                markReset: () => toasts?.markReset(),
              }),
      }),
      ...createProjectRoutes({ service: projects }),
      ...createTerminalRoutes({ registry: terminals }),
      ...createSessionRoutes({ service: sessions }),
    },
    snapshot: ctx.snapshot,
    uiToken: createUiToken(),
    ready: () => ready,
    hookTokens,
    helloSigner: (hello) => keys.signHello(hello),
    audit,
    log,
  });
  progress.api = api;
  api.registerTerminalStream(keystrokes.wrap(createTerminalStreamHandler(terminals)));
  ctx.attachPublisher(api.publish);
  deps.onApiReady?.(api);
  step('api');

  const cli =
    deps.claude === null
      ? { found: false, version: null, supported: false }
      : { found: true, ...(await readClaudeVersion(deps.claude)) };
  ctx.setStatus({ cli });
  step('claude-version');
  void sessions.vscodeAvailable().then((available) => {
    ctx.setStatus({ vscodeAvailable: available });
  });

  await poller.pollNow();
  step('poll');
  tracker.tick();
  step('tick');
  await projects.resumePending();
  await sessions.resumePending();
  step('resume');
  // Helpers and the guard that spooled or parked while the app was coming up.
  await importOnce();
  step('spool-again');
  poller.start();
  step('poller');
  ready = true;
  ctx.setReady(true);
  step('ready');

  // From ready on: the asker rejoin clock (REJOIN_S), the pause counter and the case feeds.
  cases.reopenAfterRestart();
  paused.onRestart();
  const disconnectFeeds = connectCaseFeeds({
    cases,
    decisionOf: (caseId) => getCase(store.db, caseId)?.decision?.kind ?? null,
    stall,
    paused,
  });
  const tickMs = deps.caseTickMs ?? CASE_TICK_MS;
  const tick = (): void => {
    for (const [name, run] of [
      [
        'Case sweep',
        () => {
          cases.sweep();
        },
      ],
      [
        'Signal tick',
        () => {
          signals.tick();
        },
      ],
      [
        'Stall tick',
        () => {
          stall.tick();
        },
      ],
    ] as const) {
      try {
        run();
      } catch (error) {
        log(`${name} failed: ${error instanceof Error ? error.message : 'error'}`);
      }
    }
    void chains.check();
  };
  const ticker = setInterval(tick, tickMs);
  if (deps.powerMonitor !== undefined) {
    registerPowerResume(deps.powerMonitor, () => {
      stall.onPowerResume();
    });
  }
  // A holder, so the after-ready part and close see each other's writes.
  const life: { closed: boolean; watcher: IntegrityWatch | null } = {
    closed: false,
    watcher: null,
  };
  const afterReady = (async () => {
    // Pre-scrub backups may hold prompts; they go once the scrubbed store is in use.
    const scrub = deleteScrubBackup(paths.backupDir);
    if (scrub.failed.length > 0) {
      log(
        `Could not delete ${String(scrub.failed.length)} old backup file(s) in the secret folder.`,
      );
    }
    if (toasts !== null) {
      await toasts.hygiene((caseId) => {
        const view = cases.get(caseId);
        return view === undefined || FINAL_STATES.has(view.state);
      });
    }
    if (bundle !== null && !life.closed) {
      life.watcher = watchIntegrity({
        watch: deps.watch ?? nodeWatch,
        paths,
        bundle,
        emit: integrityNotice,
      });
    }
  })().catch((error: unknown) => {
    log(`After-start step failed: ${error instanceof Error ? error.message : 'error'}`);
  });

  return {
    ctx,
    store,
    actions,
    api,
    tracker,
    poller,
    terminals,
    projects,
    sessions,
    cases,
    rules,
    chains,
    pty,
    afterReady,
    close: async () => {
      if (life.closed) return;
      life.closed = true;
      clearInterval(ticker);
      poller.stop();
      setEnvelopeListener(null);
      disconnectFeeds();
      await afterReady;
      await chains.idle();
      await ctx.flush();
      life.watcher?.close();
      terminals.closeAll();
      try {
        await api.close();
      } finally {
        store.close();
      }
    },
  };
}
