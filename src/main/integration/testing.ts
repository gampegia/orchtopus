// Shared rig of the Task 20c integration tests: the real startup on the fake claude CLI, with a
// temp repository, a temp state folder, the built guard and a stand-in hook helper next to its
// wasm files (the guard bundle needs them). The guard is built into a temp folder, never `out/`,
// because `npm run check` runs the tests before the build.
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildGuard } from '../../../scripts/build-guard.mjs';
import type { StartSessionInput } from '../sessions/session-service';
import { setupFakeClaude, sleep, trackedPtySpawn, type FakeClaude } from '../adapter/testing';
import type { AclTools } from '../api/acl';
import { BUILDING_BLOCKS_DIR } from '../base-setup/building-blocks';
import { claudeConfigPaths } from '../claude/claude-home';
import { resolveDataPaths, type DataPaths } from '../data-folder';
import { runStartup, type RunningApp, type StartupDeps } from '../startup';
import { makeTempDir, type TempDir } from '../store/testing';
import { createTempRepo, type TempRepo } from '../test-helpers/temp-repo';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
export const BLOCKS_DIR = join(REPO_ROOT, BUILDING_BLOCKS_DIR);
const NODE_MODULES = join(REPO_ROOT, 'node_modules');
const WASM_FILES = [
  join(NODE_MODULES, 'web-tree-sitter', 'web-tree-sitter.wasm'),
  join(NODE_MODULES, 'tree-sitter-powershell', 'tree-sitter-powershell.wasm'),
];

export interface AppAssets {
  dir: TempDir;
  /** The folder holding the built `register.mjs`. */
  guardBuildDir: string;
  /** A stand-in hook helper; its wasm files sit next to it, as in `out/main`. */
  helperBundle: string;
}

/** Builds the guard and lays out the helper once per test file (a few seconds). */
export async function buildAppAssets(): Promise<AppAssets> {
  const dir = makeTempDir();
  const guardBuildDir = join(dir.dir, 'guard-mod', 'hooks');
  await buildGuard(guardBuildDir);
  const helperBundle = join(dir.dir, 'main', 'hook-helper.js');
  mkdirSync(dirname(helperBundle), { recursive: true });
  writeFileSync(helperBundle, '// test helper\n');
  for (const wasm of WASM_FILES)
    copyFileSync(wasm, join(dirname(helperBundle), wasm.split(/[\\/]/).pop() ?? ''));
  return { dir, guardBuildDir, helperBundle };
}

const TEST_SID = 'S-1-5-21-1000-2000-3000-1001';

/**
 * ACL tools without icacls: `wide` makes the secret folder look shared, so startup recreates it.
 * `calls` records every call in order.
 */
export function fakeAclTools(opts: { wide: boolean }): AclTools & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    currentSid: () => Promise.resolve(TEST_SID),
    readSddl: () => {
      calls.push('readSddl');
      return Promise.resolve(opts.wide ? 'D:(A;OICI;FA;;;WD)' : `D:P(A;OICI;FA;;;${TEST_SID})`);
    },
    reset: () => {
      calls.push('reset');
      return Promise.resolve();
    },
    grant: () => {
      calls.push('grant');
      return Promise.resolve();
    },
    remove: (dir) => {
      calls.push('remove');
      rmSync(dir, { recursive: true, force: true });
      return Promise.resolve();
    },
  };
}

export interface AppRig {
  fake: FakeClaude;
  temp: TempDir;
  paths: DataPaths;
  repo: TempRepo;
  deps(overrides?: Partial<StartupDeps>): StartupDeps;
  /** Runs the startup; the app is closed by `close`. */
  start(overrides?: Partial<StartupDeps>): Promise<RunningApp>;
  /** Adds the temp repository as a project and returns its id. */
  addProject(app: RunningApp): Promise<string>;
  /** Writes the fake CLI's `plugins.json` (list, validate, auth; `listFails` fails the list). */
  setMods(mods: {
    list?: unknown[];
    validate?: Record<string, unknown>;
    auth?: unknown;
    listFails?: boolean;
  }): void;
  startInput(projectId: string, task: string): StartSessionInput;
  close(): Promise<void>;
}

export async function createAppRig(assets: AppAssets): Promise<AppRig> {
  const fake = setupFakeClaude();
  const pty = trackedPtySpawn();
  const temp = makeTempDir();
  const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
  const repo = await createTempRepo({ withRemote: true });
  writeFileSync(
    join(fake.root, 'cfg', '.claude.json'),
    JSON.stringify({
      projects: { [repo.root.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } },
    }),
  );
  const apps: RunningApp[] = [];
  let counter = 0;
  const deps = (overrides: Partial<StartupDeps> = {}): StartupDeps => ({
    paths,
    hookSource: { exePath: process.execPath, helperBundle: assets.helperBundle },
    guardBuildDir: assets.guardBuildDir,
    claude: fake.cmd,
    spawnPty: pty.spawn,
    buildingBlocksDir: BLOCKS_DIR,
    claudePaths: claudeConfigPaths({ CLAUDE_CONFIG_DIR: join(fake.root, 'cfg') }, fake.root),
    env: {},
    appVersion: '0.0.0-test',
    allowedOrigins: ['app://orchtopus'],
    preferredPort: 0,
    shell: { openPath: () => Promise.resolve(''), openExternal: () => Promise.resolve() },
    whereCode: () => Promise.resolve(false),
    log: () => undefined,
    pollIntervalMs: 60_000,
    caseTickMs: 60_000,
    aclTools: fakeAclTools({ wide: false }),
    managedPolicy: () => Promise.resolve({ managedSettings: false, managedMcp: false }),
    ...overrides,
  });
  return {
    fake,
    temp,
    paths,
    repo,
    deps,
    start: async (overrides) => {
      const app = await runStartup(deps(overrides));
      apps.push(app);
      return app;
    },
    addProject: async (app) => {
      const project = await app.projects.add({
        path: repo.root,
        checkCommands: { test: null, lint: null, typecheck: null },
        copyList: [],
        branchPrefix: 'orch/',
      });
      return project.id;
    },
    setMods: (mods) => {
      const home = join(fake.root, 'cfg', 'fake');
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'plugins.json'), JSON.stringify(mods));
    },
    startInput: (projectId, task) => {
      counter += 1;
      return {
        projectId,
        task,
        branch: `orch/${task}`,
        base: 'local',
        prompt: null,
        model: null,
        effort: null,
        mode: 'auto',
        requestId: `request-${String(counter).padStart(4, '0')}`,
      };
    },
    close: async () => {
      for (const app of apps.splice(0)) await app.close();
      await pty.allExited();
      await fake.cleanup();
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
