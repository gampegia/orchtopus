import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import { ClaudeVersionError } from '../../shared/claude-version';
import { gateClaudeVersion } from './version-gate';

const SRC = resolve(import.meta.dirname, '..', '..');
/** The floor as a quoted literal or inside a template literal; a bare comment cite does not count. */
const FLOOR_LITERAL = /(['"])2\.1\.332\1|`[^`\n]*2\.1\.332[^`\n]*`/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out;
}

/** Non-test sources under `root` that write the floor literal, as `/`-separated relative paths. */
function floorLiteralFiles(root: string): string[] {
  return sourceFiles(root)
    .filter((file) => FLOOR_LITERAL.test(readFileSync(file, 'utf8')))
    .map((file) => relative(root, file).replaceAll('\\', '/'))
    .sort();
}

let temp: TempDir;

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
  temp.remove();
});

describe('gateClaudeVersion', () => {
  it('2.1.331 is refused with the reason and the update command', async () => {
    const gate = gateClaudeVersion(() => Promise.resolve('2.1.331'));
    await expect(gate).rejects.toThrow(ClaudeVersionError);
    await expect(gateClaudeVersion(() => Promise.resolve('2.1.331'))).rejects.toThrow(
      'Claude Code 2.1.331 is older than 2.1.332, the minimum for Orchtopus sessions. Update it with: claude update',
    );
  });

  it('2.1.332 and 2.2.0 pass and return the version', async () => {
    await expect(gateClaudeVersion(() => Promise.resolve('2.1.332'))).resolves.toBe('2.1.332');
    await expect(gateClaudeVersion(() => Promise.resolve('2.2.0'))).resolves.toBe('2.2.0');
  });

  it('null is refused', async () => {
    await expect(gateClaudeVersion(() => Promise.resolve(null))).rejects.toThrow(
      ClaudeVersionError,
    );
  });
});

describe('the floor is defined once', () => {
  it('only claude-version.ts writes the floor literal in non-test src/', () => {
    expect(floorLiteralFiles(SRC)).toEqual(['shared/claude-version.ts']);
  });

  it('twin: a planted literal in another source file is found', () => {
    mkdirSync(join(temp.dir, 'shared'), { recursive: true });
    mkdirSync(join(temp.dir, 'main'), { recursive: true });
    writeFileSync(join(temp.dir, 'shared', 'claude-version.ts'), "export const X = '2.1.332';\n");
    writeFileSync(join(temp.dir, 'main', 'planted.ts'), 'const floor = "2.1.332";\n');
    writeFileSync(join(temp.dir, 'main', 'templated.ts'), 'const t = `needs 2.1.332 or newer`;\n');
    writeFileSync(join(temp.dir, 'main', 'cited.ts'), '// observed on CLI 2.1.332\n');
    writeFileSync(join(temp.dir, 'main', 'planted.test.ts'), "const v = '2.1.332';\n");
    expect(floorLiteralFiles(temp.dir)).not.toEqual(['shared/claude-version.ts']);
    expect(floorLiteralFiles(temp.dir)).toEqual([
      'main/planted.ts',
      'main/templated.ts',
      'shared/claude-version.ts',
    ]);
  });
});
