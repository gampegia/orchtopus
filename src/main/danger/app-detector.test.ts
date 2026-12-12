import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDataPaths } from '../data-folder';
import type { GitRunner } from '../git/runner';
import { openStore, type Store } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { createAppDetector } from './app-detector';

const NODE_MODULES = join(process.cwd(), 'node_modules');
const TREE_SITTER_WASM = join(NODE_MODULES, 'web-tree-sitter', 'web-tree-sitter.wasm');
const POWERSHELL_WASM = join(NODE_MODULES, 'tree-sitter-powershell', 'tree-sitter-powershell.wasm');

let temp: TempDir | null = null;
let store: Store | null = null;

afterEach(() => {
  store?.close();
  store = null;
  temp?.remove();
  temp = null;
});

function deferred<T>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function stubGitRunner(branch = 'upload-fix'): GitRunner {
  return {
    exe: 'C:\\Program Files\\Git\\cmd\\git.exe',
    run: (args) => {
      if (args[0] === 'symbolic-ref') {
        return Promise.resolve({ code: 0, stdout: `${branch}\n`, stderr: '', timedOut: false });
      }
      if (args[0] === 'config' && args.includes('push.default')) {
        return Promise.resolve({ code: 0, stdout: 'simple\0', stderr: '', timedOut: false });
      }
      return Promise.resolve({ code: 1, stdout: '', stderr: '', timedOut: false });
    },
  };
}

describe('createAppDetector hardening', () => {
  it('serializes per-project loadRules and deduplicates concurrent ensureRules', async () => {
    temp = makeTempDir();
    const paths = resolveDataPaths({ env: {}, appData: join(temp.dir, 'AppData') });
    const projectId = 'acme-app';
    const firstSettings = deferred<{
      disabled: string[];
      enabled: string[];
      exemptRegenerable: boolean;
    }>();
    const secondSettings = deferred<{
      disabled: string[];
      enabled: string[];
      exemptRegenerable: boolean;
    }>();
    let calls = 0;

    const detector = createAppDetector({
      paths,
      gitRunner: stubGitRunner(),
      wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
      ruleSettings: async () => {
        calls += 1;
        return calls === 1 ? firstSettings.promise : secondSettings.promise;
      },
    });

    // Overlapping loadRules calls must serialize so the later load always wins.
    const rulesPath = join(paths.projectsDir, projectId, 'danger-rules.json');
    mkdirSync(dirname(rulesPath), { recursive: true });
    writeFileSync(
      rulesPath,
      JSON.stringify({
        rules: [
          {
            id: 'custom-one',
            kind: 'hold',
            default: true,
            title: 'Custom one',
            plain: 'Runs one.',
            match: [{ program: ['acme-one'] }],
          },
        ],
      }),
      'utf8',
    );
    const load1 = detector.loadRules(projectId);
    const load2 = detector.loadRules(projectId);

    // Update rules file before load2 runs; if load1 resolved after load2, custom-two would be lost.
    writeFileSync(
      rulesPath,
      JSON.stringify({
        rules: [
          {
            id: 'custom-two',
            kind: 'hold',
            default: true,
            title: 'Custom two',
            plain: 'Runs two.',
            match: [{ program: ['acme-two'] }],
          },
        ],
      }),
      'utf8',
    );
    secondSettings.resolve({ disabled: [], enabled: [], exemptRegenerable: false });
    firstSettings.resolve({ disabled: [], enabled: [], exemptRegenerable: true });

    await Promise.all([load1, load2]);
    const verdict2 = await detector.classify({
      tool: 'Bash',
      input: { command: 'acme-two' },
      cwd: temp.dir,
      worktree: temp.dir,
      projectId,
    });
    expect(verdict2).toEqual({ kind: 'hold', ruleIds: ['custom-two'] });

    // Concurrent ensureRules for a fresh project shares a single loadRules call.
    const beforeCalls = calls;
    await Promise.all([
      detector.classify({
        tool: 'Bash',
        input: { command: 'npm test' },
        cwd: temp.dir,
        worktree: temp.dir,
        projectId: 'acme-web',
      }),
      detector.classify({
        tool: 'Bash',
        input: { command: 'npm test' },
        cwd: temp.dir,
        worktree: temp.dir,
        projectId: 'acme-web',
      }),
    ]);
    expect(calls - beforeCalls).toBe(1);
  });

  it('uses store defaultBranch + prTarget, and falls back to main when defaultBranch is missing in store', async () => {
    temp = makeTempDir();
    const paths = resolveDataPaths({ env: {}, appData: join(temp.dir, 'AppData') });
    mkdirSync(paths.secretDir, { recursive: true });
    store = openStore(paths.stateDb);

    store.append({
      id: 'proj-trunk',
      type: 'project.added',
      at: '2026-12-01T10:00:00.000Z',
      projectId: 'acme-trunk',
      payload: {
        name: 'acme-trunk',
        path: temp.dir,
        config: {
          schemaVersion: 1,
          id: 'acme-trunk',
          name: 'acme-trunk',
          path: temp.dir,
          defaultBranch: 'trunk',
        },
      },
    });
    store.append({
      id: 'proj-empty',
      type: 'project.added',
      at: '2026-12-01T10:00:01.000Z',
      projectId: 'acme-empty',
      payload: {
        name: 'acme-empty',
        path: temp.dir,
        config: { schemaVersion: 1, id: 'acme-empty', name: 'acme-empty', path: temp.dir },
      },
    });

    const detector = createAppDetector({
      paths,
      store,
      gitRunner: stubGitRunner(),
      wasm: { treeSitterWasm: TREE_SITTER_WASM, powershellWasm: POWERSHELL_WASM },
      prTarget: (sid) => (sid === 'upload-fix' ? 'release' : null),
    });

    expect(
      await detector.classify({
        tool: 'Bash',
        input: { command: 'git push origin trunk' },
        cwd: temp.dir,
        worktree: temp.dir,
        projectId: 'acme-trunk',
        sessionId: 'upload-fix',
      }),
    ).toMatchObject({ kind: 'hard-block', ruleId: 'push-protected-branch' });

    expect(
      await detector.classify({
        tool: 'Bash',
        input: { command: 'git push origin release' },
        cwd: temp.dir,
        worktree: temp.dir,
        projectId: 'acme-trunk',
        sessionId: 'upload-fix',
      }),
    ).toMatchObject({ kind: 'hard-block', ruleId: 'push-protected-branch' });

    expect(
      await detector.classify({
        tool: 'Bash',
        input: { command: 'git push origin upload-fix' },
        cwd: temp.dir,
        worktree: temp.dir,
        projectId: 'acme-trunk',
        sessionId: 'upload-fix',
      }),
    ).toEqual({ kind: 'pass' });

    // Project in store without defaultBranch must still fall back to protecting ['main'].
    expect(
      await detector.classify({
        tool: 'Bash',
        input: { command: 'git push origin main' },
        cwd: temp.dir,
        worktree: temp.dir,
        projectId: 'acme-empty',
      }),
    ).toMatchObject({ kind: 'hard-block', ruleId: 'push-protected-branch' });
  });
});
