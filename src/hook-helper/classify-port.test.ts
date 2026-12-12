import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionFiles, statePaths } from '../main/data-folder';
import { makeTempDir, type TempDir } from '../main/store/testing';
import type { ParserHost } from '../shared/detector/types';
import {
  loadClassify,
  readSessionContext,
  resolveBinDir,
  UNREADABLE_VERDICT,
} from './classify-port';

let temp: TempDir | null = null;

afterEach(() => {
  temp?.remove();
  temp = null;
  vi.restoreAllMocks();
});

const SESSION = 'upload-fix';

function validContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    worktree: 'C:\\work\\acme-app\\.claude\\worktrees\\upload-fix',
    projectId: 'acme-app',
    protectedBranches: ['main'],
    gitExe: 'C:\\Program Files\\Git\\cmd\\git.exe',
    hooksDir: 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus\\bin\\no-hooks',
    home: 'C:\\Users\\demo',
    dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus',
    ruleSettings: { disabled: [], enabled: [], exemptRegenerable: true },
    projectRules: [],
    ...overrides,
  };
}

function writeSessionContext(stateRoot: string, value: unknown): void {
  const file = sessionFiles(statePaths(stateRoot), SESSION).context;
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

describe('readSessionContext & loadClassify fail-closed validation', () => {
  it.each<[string, Record<string, unknown>]>([
    ['non-v1', validContext({ v: 2 })],
    ['missing worktree', validContext({ worktree: '' })],
    ['unsafe projectId', validContext({ projectId: '../escape' })],
    ['missing protectedBranches', validContext({ protectedBranches: 'main' })],
    ['missing home', validContext({ home: '' })],
    ['missing dataDir', validContext({ dataDir: '' })],
    ['missing hooksDir', validContext({ hooksDir: '' })],
    ['empty ruleSettings', validContext({ ruleSettings: {} })],
    [
      'non-boolean exemptRegenerable',
      validContext({ ruleSettings: { disabled: [], enabled: [], exemptRegenerable: 'yes' } }),
    ],
    [
      'invalid ruleSettings disabled',
      validContext({ ruleSettings: { disabled: 'rm', enabled: [], exemptRegenerable: false } }),
    ],
    ['non-array projectRules', validContext({ projectRules: {} })],
    [
      'malformed projectRule entry',
      validContext({ projectRules: [{ id: 'bad-rule', kind: 'hold' }] }),
    ],
    [
      'special clause in projectRules',
      validContext({
        projectRules: [
          {
            id: 'custom-special',
            kind: 'hold',
            default: true,
            title: 'Bad',
            plain: 'Bad.',
            match: [{ special: 'push-protected-branch' }],
          },
        ],
      }),
    ],
    ['UNC gitExe', validContext({ gitExe: '\\\\evil\\share\\git.exe' })],
    ['bare gitExe on Windows', validContext({ gitExe: 'git' })],
    ['numeric gitExe', validContext({ gitExe: 123 })],
  ])('readSessionContext returns null for %s', (_name, ctx) => {
    temp = makeTempDir();
    const paths = statePaths(temp.dir);
    writeSessionContext(temp.dir, ctx);
    expect(
      readSessionContext({ readFile: (p) => readFileSync(p, 'utf8') }, paths, SESSION),
    ).toBeNull();
  });

  it('loadClassify returns UNREADABLE_VERDICT immediately without touching parsers when context is missing or damaged', async () => {
    temp = makeTempDir();
    const parsers = {
      parse: vi.fn(),
    } as unknown as ParserHost;
    let parserGetterCalls = 0;
    const classify = await loadClassify({
      argv: ['classify', '--session', SESSION],
      env: { ORCHTOPUS_STATE: temp.dir, ORCHTOPUS_SESSION: SESSION },
      readFile: () => {
        throw new Error('ENOENT');
      },
      get parsers() {
        parserGetterCalls += 1;
        return parsers;
      },
    });
    const verdict = await classify({
      tool: 'Bash',
      input: { command: 'npm test' },
      cwd: 'C:\\work\\acme-app',
      worktree: 'C:\\work\\acme-app',
      projectId: 'acme-app',
    });
    expect(verdict).toEqual(UNREADABLE_VERDICT);
    expect(parserGetterCalls).toBe(0);
  });

  it.each([
    '\\\\server\\share\\Orchtopus',
    '\\\\?\\C:\\Orchtopus',
    '\\relative-root',
    'relative\\state',
    '',
  ])(
    'loadClassify rejects non-local ORCHTOPUS_STATE %s with UNREADABLE_VERDICT',
    async (badState) => {
      const readFile = vi.fn(() => {
        throw new Error('should not read');
      });
      const classify = await loadClassify({
        argv: ['classify', '--session', SESSION],
        env: { ORCHTOPUS_STATE: badState, ORCHTOPUS_SESSION: SESSION },
        readFile,
      });
      const verdict = await classify({
        tool: 'Bash',
        input: { command: 'npm test' },
        cwd: 'C:\\work\\acme-app',
        worktree: 'C:\\work\\acme-app',
        projectId: 'acme-app',
      });
      expect(verdict).toEqual(UNREADABLE_VERDICT);
      expect(readFile).not.toHaveBeenCalled();
    },
  );

  it('resolveBinDir requires both wasm files and prefers paths.binDir over argv[1]', () => {
    temp = makeTempDir();
    const paths = statePaths(join(temp.dir, 'state'));
    const argvDir = join(temp.dir, 'argv-bin');
    mkdirSync(paths.binDir, { recursive: true });
    mkdirSync(argvDir, { recursive: true });

    // Only one wasm file in paths.binDir -> must skip incomplete binDir and pick argvDir (which has both).
    writeFileSync(join(paths.binDir, 'web-tree-sitter.wasm'), 'ts');
    writeFileSync(join(argvDir, 'web-tree-sitter.wasm'), 'ts');
    writeFileSync(join(argvDir, 'tree-sitter-powershell.wasm'), 'ps');
    expect(resolveBinDir(paths, join(argvDir, 'hook-helper.js'))).toBe(argvDir);

    // Once paths.binDir also has both wasm files, paths.binDir wins over argv[1].
    writeFileSync(join(paths.binDir, 'tree-sitter-powershell.wasm'), 'ps');
    expect(resolveBinDir(paths, join(argvDir, 'hook-helper.js'))).toBe(paths.binDir);
  });
});
