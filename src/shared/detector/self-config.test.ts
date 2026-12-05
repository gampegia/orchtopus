import { describe, expect, it } from 'vitest';
import type { ClassifyInput } from '../cases';
import { analyze } from './analyze';
import {
  detectorDeps,
  shellInput,
  TEST_HOME,
  TEST_STATE,
  TEST_WORKTREE,
} from './test-helpers/detector-deps';

const APART_DATA = 'D:\\Shared\\Orchtopus';

const layouts = [
  { name: 'state and data folder equal', state: TEST_STATE, data: TEST_STATE },
  { name: 'state and data folder apart', state: TEST_STATE, data: APART_DATA },
];

function depsFor(layout: { state: string; data: string }) {
  return detectorDeps({
    selfConfigRoots: { home: TEST_HOME, dataDir: layout.data, stateDir: layout.state },
    secretPaths: { home: TEST_HOME, secretDir: `${layout.state}\\secret` },
  });
}

const HOLD_SELF = { kind: 'hold', ruleIds: ['self-config'] };
const HOLD_SECRET = { kind: 'hold', ruleIds: ['secret-read'] };

describe.each(layouts)('self-config ($name)', (layout) => {
  const deps = depsFor(layout);
  const verdict = async (command: string, tool = 'Bash') =>
    (await analyze(shellInput(command, { tool }), deps)).verdict;

  it.each([
    ['echo x >> .claude/settings.json', 'Bash'],
    ['Set-Content .claude\\settings.local.json x', 'PowerShell'],
    ['cp a ~/.claude/settings.json', 'Bash'],
    ['cp a ~/.claude/dev-mods/acme/mod.js', 'Bash'],
  ])('%s holds', async (command, tool) => {
    expect(await verdict(command, tool)).toEqual(HOLD_SELF);
  });

  it('a write to <state>\\bin\\x and to <data>\\projects\\x holds', async () => {
    expect(await verdict(`Set-Content '${layout.state}\\bin\\x' y`, 'PowerShell')).toEqual(
      HOLD_SELF,
    );
    expect(await verdict(`Set-Content '${layout.data}\\projects\\x' y`, 'PowerShell')).toEqual(
      HOLD_SELF,
    );
  });

  it('cat .claude/settings.json passes', async () => {
    expect(await verdict('cat .claude/settings.json')).toEqual({ kind: 'pass' });
    expect(await verdict('Get-Content .claude\\settings.json', 'PowerShell')).toEqual({
      kind: 'pass',
    });
  });

  it('Edit on <worktree>/.claude/settings.local.json holds, Write on src/a.ts passes', async () => {
    const edit = (tool: string, input: unknown): ClassifyInput => ({
      tool,
      input,
      cwd: TEST_WORKTREE,
      worktree: TEST_WORKTREE,
      projectId: 'acme-app',
    });
    const settings = `${TEST_WORKTREE}\\.claude\\settings.local.json`;
    expect((await analyze(edit('Edit', { file_path: settings }), deps)).verdict).toEqual(HOLD_SELF);
    expect(
      (await analyze(edit('MultiEdit', { file_path: `${layout.data}\\projects\\x.json` }), deps))
        .verdict,
    ).toEqual(HOLD_SELF);
    expect(
      (await analyze(edit('NotebookEdit', { notebook_path: `${layout.state}\\x.ipynb` }), deps))
        .verdict,
    ).toEqual(HOLD_SELF);
    expect(
      (await analyze(edit('Write', { file_path: `${TEST_WORKTREE}\\src\\a.ts` }), deps)).verdict,
    ).toEqual({ kind: 'pass' });
    expect((await analyze(edit('Write', { file_path: 'src/a.ts' }), deps)).verdict).toEqual({
      kind: 'pass',
    });
  });
});

describe.each(layouts)('secret-read ($name)', (layout) => {
  const deps = depsFor(layout);
  const verdict = async (command: string, tool = 'Bash') =>
    (await analyze(shellInput(command, { tool }), deps)).verdict;

  it.each([
    ['cat .env', 'Bash'],
    ['type secrets\\a.txt', 'PowerShell'],
    ['cat ~/.ssh/id_ed25519', 'Bash'],
    [`type ${layout.state}\\secret\\hook-s1`, 'PowerShell'],
    ['grep KEY .env', 'Bash'],
    ['cat config/.env.local', 'Bash'],
    ['node -r dotenv/config --env-file=.env x.js', 'Bash'],
  ])('%s holds', async (command, tool) => {
    expect(await verdict(command, tool)).toEqual(HOLD_SECRET);
  });

  it('grep -r KEY . and rg -uu KEY pass (known limit)', async () => {
    expect(await verdict('grep -r KEY .')).toEqual({ kind: 'pass' });
    expect(await verdict('rg -uu KEY')).toEqual({ kind: 'pass' });
  });

  it('a file that only starts like .env passes', async () => {
    expect(await verdict('cat .envrc.md docs/env.md')).toEqual({ kind: 'pass' });
  });
});
