import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { processTestFiles } from './vitest-process-files.mts';

const root = join(import.meta.dirname, '..');

// Rule 1 (text): a test file that itself starts children belongs in the process project.
// Calls are matched with `(` so a string literal like 'spawn' does not count.
const spawnPattern =
  /\b(execFile|execFileSync|spawn|spawnSync|execa)\(|\b(runGit|createTempRepo)\b|node-pty|node:child_process|\bfork\(/;

// Rule 2 (import graph): a test with a value import of a source file that imports
// node:child_process, node-pty or the spawn registry (process/spawn) reaches a spawner through a
// helper: git.ts, cli.ts and session-service.ts no longer import node:child_process themselves.
const spawnerImport = /node:child_process|node-pty|process\/spawn/;
const valueImport = /^import\s+(?!type\b)[^;]*?from\s+['"](\.[^'"]+)['"]/gm;

function sourceFiles(dir: string, test: boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full, test));
    else if (/\.tsx?$/.test(name) && /\.test\.tsx?$/.test(name) === test) {
      out.push(relative(root, full).replaceAll('\\', '/'));
    }
  }
  return out;
}

type Read = (file: string) => string;

function textSpawners(list: readonly string[], tests: string[], read: Read): string[] {
  return tests.filter((f) => spawnPattern.test(read(f)) && !list.includes(f));
}

function graphSpawners(
  list: readonly string[],
  tests: string[],
  spawnerSources: Set<string>,
  read: Read,
): string[] {
  return tests.filter((f) => {
    if (list.includes(f)) return false;
    for (const m of read(f).matchAll(valueImport)) {
      const base = join(dirname(f), m[1] ?? '').replaceAll('\\', '/');
      if (spawnerSources.has(`${base}.ts`) || spawnerSources.has(`${base}/index.ts`)) return true;
    }
    return false;
  });
}

describe('vitest projects', () => {
  const tests = [
    ...sourceFiles(join(root, 'src'), true),
    ...sourceFiles(join(root, 'tooling'), true),
  ].filter((f) => f !== 'tooling/vitest-projects.test.ts');
  const sources = [
    ...sourceFiles(join(root, 'src'), false),
    ...sourceFiles(join(root, 'tooling'), false),
  ];
  const read: Read = (f) => readFileSync(join(root, f), 'utf8');
  const spawnerSources = new Set(sources.filter((f) => spawnerImport.test(read(f))));

  it('every test file that spawns by text is in the process project', () => {
    expect(textSpawners(processTestFiles, tests, read)).toEqual([]);
  });

  it('every test file that value-imports a spawning source is in the process project', () => {
    expect(spawnerSources.size).toBeGreaterThan(0);
    expect(graphSpawners(processTestFiles, tests, spawnerSources, read)).toEqual([]);
  });

  it('the process list names only existing files, once each', () => {
    expect(processTestFiles.filter((f) => !existsSync(join(root, f)))).toEqual([]);
    expect(new Set(processTestFiles).size).toBe(processTestFiles.length);
  });

  it('git isolation reaches unit workers', () => {
    expect(process.env['GIT_CONFIG_NOSYSTEM']).toBe('1');
    expect(process.env['GIT_CONFIG_GLOBAL']).toBeTruthy();
  });

  describe('planted violations', () => {
    const planted = 'tooling/planted-spawn.test.ts';
    const plant =
      (code: string): Read =>
      (f) =>
        f === planted ? code : read(f);

    it.each([
      ['node:child_process import', "import { x } from 'node:child_process';"],
      ['execFile call', 'execFile(cmd);'],
      ['execFileSync call', 'execFileSync(cmd);'],
      ['spawn call', 'spawn(cmd);'],
      ['spawnSync call', 'spawnSync(cmd);'],
      ['execa call', 'execa(cmd);'],
      ['runGit helper', 'await runGit(dir, args);'],
      ['createTempRepo helper', 'createTempRepo();'],
      ['node-pty', "import pty from 'node-pty';"],
      ['fork call', 'fork(script);'],
    ])('text rule flags %s missing from the list', (_name, code) => {
      expect(textSpawners(processTestFiles, [planted], plant(code))).toEqual([planted]);
    });

    it('text rule ignores the bare word as a string literal', () => {
      expect(textSpawners(processTestFiles, [planted], plant("step('a', 'spawn', fn);"))).toEqual(
        [],
      );
    });

    it('graph rule flags a value import of a spawning source', () => {
      const file = 'src/main/claude/planted.test.ts';
      const code = "import { runClaude } from './cli';";
      expect(spawnerSources.has('src/main/claude/cli.ts')).toBe(true);
      expect(graphSpawners(processTestFiles, [file], spawnerSources, () => code)).toEqual([file]);
    });

    it('graph rule flags a value import of a file that spawns through the registry', () => {
      // git.ts, cli.ts and session-service.ts no longer import node:child_process themselves.
      for (const source of [
        'src/main/git/git.ts',
        'src/main/claude/cli.ts',
        'src/main/sessions/session-service.ts',
      ]) {
        expect(read(source)).not.toMatch(/node:child_process/);
        expect(spawnerSources.has(source), source).toBe(true);
      }
      const file = 'src/main/git/planted.test.ts';
      const code = "import { gitOut } from './git';";
      expect(graphSpawners(processTestFiles, [file], spawnerSources, () => code)).toEqual([file]);
    });

    it('spawnerImport matches an import of process/spawn', () => {
      expect(spawnerImport.test("import { spawnFile } from '../process/spawn';")).toBe(true);
      expect(spawnerImport.test("import { join } from 'node:path';")).toBe(false);
    });

    it('graph rule ignores a type-only import and a listed file', () => {
      const file = 'src/main/claude/planted.test.ts';
      const typeOnly = "import type { RunOptions } from './cli';";
      expect(graphSpawners(processTestFiles, [file], spawnerSources, () => typeOnly)).toEqual([]);
      expect(
        graphSpawners(
          ['src/main/claude/planted.test.ts'],
          [file],
          spawnerSources,
          () => "import { runClaude } from './cli';",
        ),
      ).toEqual([]);
    });
  });
});
