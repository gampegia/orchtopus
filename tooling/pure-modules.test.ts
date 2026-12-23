// Keeps two module boundaries of M2 honest (plan Task 2):
// - Pure modules import no `node:` module and no package, so the guard bundle can inline them.
// - Node-only shared modules stay out of the web project: tsconfig.web.json excludes them, and
//   neither the renderer nor a shared file the web project includes imports them.
// Each check has a planted-violation twin, so a check that can never fail is caught.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');

const PURE_MODULES = [
  'src/shared/cases.ts',
  'src/shared/canonical-json.ts',
  'src/shared/tool-input.ts',
  'src/shared/redact.ts',
  'src/shared/park-record.ts',
  'src/shared/hidden-chars.ts',
  'src/shared/capabilities.ts',
  'src/shared/state-layout.ts',
  'src/shared/signed-types.ts',
  'src/shared/wire-values.ts',
  'src/shared/pr-api.ts',
  'src/main/timings.ts',
];

const NODE_ONLY_FILES = [
  'src/shared/hash.ts',
  'src/shared/decision-signing.ts',
  'src/shared/pr-block.ts',
];
const NODE_ONLY_DIR = 'src/shared/detector';
const NODE_ONLY_EXCLUDES = [...NODE_ONLY_FILES, `${NODE_ONLY_DIR}/**`];

const temp = mkdtempSync(join(tmpdir(), 'orchtopus-pure-'));

afterAll(() => {
  rmSync(temp, { recursive: true, force: true });
});

function posix(path: string): string {
  return path.split('\\').join('/');
}

function repoPath(absolute: string): string {
  return posix(relative(ROOT, absolute));
}

/** Every module specifier a file names: static and dynamic imports, re-exports and require. */
function specifiers(source: string): string[] {
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((m) => m[1] ?? ''));
}

/** The repository path a relative specifier points at, without extension; null for others. */
function target(file: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  return repoPath(resolve(dirname(file), specifier)).replace(/\.(ts|tsx|mts|js)$/, '');
}

function withoutExtension(path: string): string {
  return path.replace(/\.(ts|tsx)$/, '');
}

/** Reasons a pure module is not pure: a `node:` or package import, or a non-pure local import. */
function purityViolations(file: string, pure: readonly string[]): string[] {
  const allowed = new Set(pure.map(withoutExtension));
  const found: string[] = [];
  for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
    const local = target(file, specifier);
    if (local === null) found.push(specifier);
    else if (!allowed.has(local)) found.push(`${specifier} (not a pure module)`);
  }
  return found;
}

function isNodeOnly(path: string): boolean {
  return (
    NODE_ONLY_FILES.map(withoutExtension).includes(path) || path.startsWith(`${NODE_ONLY_DIR}/`)
  );
}

/** Imports of a file (read from disk unless given) that point at a Node-only shared module. */
function nodeOnlyImports(file: string, source = readFileSync(file, 'utf8')): string[] {
  return specifiers(source).filter((specifier) => {
    const local = target(file, specifier);
    return local !== null && isNodeOnly(local);
  });
}

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Shared files the web project includes: not a test and not excluded as Node-only. */
function webSharedFiles(): string[] {
  return sourceFiles('src/shared').filter((file) => {
    const path = repoPath(file);
    return !path.endsWith('.test.ts') && !isNodeOnly(withoutExtension(path));
  });
}

function missingExcludes(tsconfig: { exclude?: string[] }): string[] {
  const exclude = tsconfig.exclude ?? [];
  return NODE_ONLY_EXCLUDES.filter((entry) => !exclude.includes(entry));
}

function plant(name: string, text: string): string {
  const file = join(temp, name);
  writeFileSync(file, text);
  return file;
}

describe('pure modules', () => {
  it('import no node: module and no package', () => {
    for (const path of PURE_MODULES) {
      expect(purityViolations(join(ROOT, path), PURE_MODULES), path).toEqual([]);
    }
  });

  it('the check fails on a planted file with a node: import or a package import', () => {
    const file = plant('planted.ts', "import { join } from 'node:path';\nexport const x = join;\n");
    expect(purityViolations(file, [])).toEqual(['node:path']);
    const pkg = plant('planted-pkg.ts', "export { z } from 'zod';\n");
    expect(purityViolations(pkg, [])).toEqual(['zod']);
    const lazy = plant('planted-lazy.ts', "const m = await import('node:fs');\n");
    expect(purityViolations(lazy, [])).toEqual(['node:fs']);
    const local = plant('planted-local.ts', "import { sha256Hex } from './hash';\n");
    expect(purityViolations(local, [])).toEqual(['./hash (not a pure module)']);
  });
});

/** decision-signing.ts may import only these: node:crypto and pure modules. */
const SIGNING_IMPORTS = ['node:crypto', './canonical-json', './signed-types', './wire-values'];

function signingViolations(source: string): string[] {
  return specifiers(source).filter((specifier) => !SIGNING_IMPORTS.includes(specifier));
}

describe('decision-signing.ts', () => {
  it('imports only node:crypto and the pure modules it needs', () => {
    const source = readFileSync(join(ROOT, 'src/shared/decision-signing.ts'), 'utf8');
    expect(specifiers(source).length).toBeGreaterThan(0);
    expect(signingViolations(source)).toEqual([]);
  });

  it('the check catches a side-effect import and a double-quoted import', () => {
    const source = readFileSync(join(ROOT, 'src/shared/decision-signing.ts'), 'utf8');
    expect(signingViolations(`import 'node:fs';\n${source}`)).toEqual(['node:fs']);
    expect(signingViolations(`import { sha256Hex } from "./hash";\n${source}`)).toEqual(['./hash']);
    expect(signingViolations(`${source}\nconst x = require("node:os");\n`)).toEqual(['node:os']);
  });
});

/** Imports of a shared file (read from disk unless given) that point into src/main. */
function mainImports(file: string, source = readFileSync(file, 'utf8')): string[] {
  return specifiers(source).filter((specifier) => {
    const local = target(file, specifier);
    return local !== null && local.startsWith('src/main/');
  });
}

describe('src/shared', () => {
  it('no shared file imports src/main', () => {
    const files = sourceFiles('src/shared').filter((file) => !file.endsWith('.test.ts'));
    for (const file of files) expect(mainImports(file), repoPath(file)).toEqual([]);
  });

  it('the check catches a planted import of src/main', () => {
    const shared = join(ROOT, 'src', 'shared', 'planted.ts');
    expect(mainImports(shared, "import { POLL_S } from '../main/timings';\n")).toEqual([
      '../main/timings',
    ]);
  });
});

describe('Node-only shared modules', () => {
  it('tsconfig.web.json excludes hash.ts, decision-signing.ts, pr-block.ts and src/shared/detector', () => {
    const tsconfig = JSON.parse(readFileSync(join(ROOT, 'tsconfig.web.json'), 'utf8')) as {
      exclude?: string[];
    };
    expect(missingExcludes(tsconfig)).toEqual([]);
  });

  it('the exclude check fails when an entry is missing', () => {
    expect(missingExcludes({ exclude: ['src/shared/**/*.test.ts', 'src/shared/hash.ts'] })).toEqual(
      ['src/shared/decision-signing.ts', 'src/shared/pr-block.ts', 'src/shared/detector/**'],
    );
  });

  it('no file under src/renderer imports them', () => {
    const files = sourceFiles('src/renderer');
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(nodeOnlyImports(file), repoPath(file)).toEqual([]);
  });

  it('no shared file the web project includes imports them', () => {
    const files = webSharedFiles();
    expect(files.map(repoPath)).toContain('src/shared/api-types.ts');
    expect(files.map(repoPath)).not.toContain('src/shared/hash.ts');
    for (const file of files) expect(nodeOnlyImports(file), repoPath(file)).toEqual([]);
  });

  it('the import check fails on a planted renderer or shared file that imports one', () => {
    const renderer = join(ROOT, 'src', 'renderer', 'planted.tsx');
    const shared = join(ROOT, 'src', 'shared', 'planted.ts');
    const cases: [string, string][] = [
      [renderer, "import { sha256Hex } from '../shared/hash';\n"],
      [renderer, "import { signAnswer } from '../shared/decision-signing.ts';\n"],
      [shared, "export { detectPrCommand } from './pr-block';\n"],
      [shared, "import type { NormalCall } from './detector/types';\n"],
    ];
    // The planted text is checked as if it lived at that path; nothing is written into src.
    for (const [file, text] of cases) expect(nodeOnlyImports(file, text), text).toHaveLength(1);
    expect(nodeOnlyImports(shared, "import { redact } from './redact';\n")).toEqual([]);
  });
});
