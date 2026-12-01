import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { processTestFiles } from './vitest-process-files.mts';

const root = join(__dirname, '..');

// A test file belongs in the process project when it starts child processes:
// node:child_process imports, execFile/spawn/fork/execa calls, node-pty, or the
// fixture and git helpers that spawn git (createTempRepo, runGit).
const spawnPattern =
  /\b(execFile|execFileSync|spawn|spawnSync|execa|runGit|createTempRepo|node-pty)\b|node:child_process|\bfork\(/;

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...testFiles(full));
    else if (name.endsWith('.test.ts')) out.push(relative(root, full).replaceAll('\\', '/'));
  }
  return out;
}

function missingFrom(list: readonly string[], files: string[], read: (f: string) => string) {
  return files.filter((f) => spawnPattern.test(read(f)) && !list.includes(f));
}

describe('vitest projects', () => {
  const files = [...testFiles(join(root, 'src')), ...testFiles(join(root, 'tooling'))].filter(
    (f) => f !== 'tooling/vitest-projects.test.ts',
  );
  const read = (f: string) => readFileSync(join(root, f), 'utf8');

  it('every process-spawning test file is in the process project', () => {
    expect(missingFrom(processTestFiles, files, read)).toEqual([]);
  });

  it('the process list names only files that exist', () => {
    expect(processTestFiles.filter((f) => !existsSync(join(root, f)))).toEqual([]);
  });

  it('flags a planted spawning file that is missing from the list', () => {
    const planted = 'tooling/planted-spawn.test.ts';
    const fake = (f: string) =>
      f === planted ? "import { spawn } from 'node:child_process';" : read(f);
    expect(missingFrom(processTestFiles, [...files, planted], fake)).toEqual([planted]);
  });
});
