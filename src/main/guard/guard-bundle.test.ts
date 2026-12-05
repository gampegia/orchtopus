// The built guard is one ES module with every import inlined (spec 2.3): a mods hooks module
// has no Node APIs and may not hold `import()`. Built into a temp folder; no test reads out/.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGuard } from '../../../scripts/build-guard.mjs';
import { makeTempDir, type TempDir } from '../store/testing';
import { bundleProblems } from './testing/mods-runtime-stub';

let temp: TempDir;
let code: string;

beforeAll(async () => {
  temp = makeTempDir();
  code = readFileSync(await buildGuard(join(temp.dir, 'guard')), 'utf8');
}, 120_000);

afterAll(() => {
  temp.remove();
});

describe('the built register.mjs', () => {
  it('has no import statement and no "node:" text', () => {
    expect(bundleProblems(code)).toEqual([]);
    expect(code).toMatch(/export \{[^}]*\bregister\b[^}]*\};/);
  });

  it('a temp source that imports node:fs fails the build, naming the module', async () => {
    const entry = join(temp.dir, 'planted.ts');
    writeFileSync(
      entry,
      "import { readFileSync } from 'node:fs';\nexport function register(): string {\n" +
        "  return readFileSync('x', 'utf8');\n}\n",
    );
    // Vite would swap node:fs for an empty stub; the build script refuses it instead.
    await expect(buildGuard(join(temp.dir, 'planted'), entry)).rejects.toThrow('node:fs');
  });

  it('the bundle check finds an import and "node:" text', () => {
    expect(bundleProblems("import { readFileSync } from 'node:fs';")).toEqual([
      'an import statement',
      '"node:" text',
    ]);
  });
});
