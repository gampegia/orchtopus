// Builds the Orchtopus guard mod (spec 2.3): src/guard-mod/register.ts and the pure shared
// modules it imports become one ES module, hooks/register.mjs, with every import inlined. A mods
// hooks module has no Node APIs and may hold no `import()`, so nothing stays external.
//
//   node scripts/build-guard.mjs     builds into out/guard-mod/hooks/register.mjs
//   buildGuard(outDir, entry?)       builds into <outDir>/register.mjs (tests use a temp folder)
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const ROOT = resolve(import.meta.dirname, '..');

export const GUARD_ENTRY = 'src/guard-mod/register.ts';
export const GUARD_FILE = 'register.mjs';

/**
 * Builds `entry` (relative to the repository root, or absolute) with Vite library mode in this
 * process and returns the path of the written register.mjs. Names are kept (no mangling): the
 * mods validator reads the hook and `.catch` function names. Comments are dropped.
 */
export async function buildGuard(outDir, entry = GUARD_ENTRY) {
  await build({
    configFile: false,
    logLevel: 'warn',
    root: ROOT,
    build: {
      outDir,
      emptyOutDir: false,
      target: 'es2024',
      minify: false,
      sourcemap: false,
      copyPublicDir: false,
      lib: {
        entry: resolve(ROOT, entry),
        formats: ['es'],
        fileName: () => GUARD_FILE,
      },
      rolldownOptions: {
        output: { comments: false },
      },
    },
  });
  return join(outDir, GUARD_FILE);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = await buildGuard(join(ROOT, 'out', 'guard-mod', 'hooks'));
  console.log(`guard mod built: ${file}`);
}
