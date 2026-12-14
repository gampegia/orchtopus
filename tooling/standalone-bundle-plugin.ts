import { builtinModules, createRequire } from 'node:module';
import { basename, dirname } from 'node:path';
import { build, type Plugin } from 'vite';

/** Which entry to bundle and where the single output file goes. Both paths are absolute. */
export interface StandaloneBundleOptions {
  readonly entry: string;
  readonly outFile: string;
}

const NODE_BUILTINS = [/^node:/, ...builtinModules];
const BUILTIN_SET = new Set(builtinModules);
const requireFromRoot = createRequire(import.meta.url);
const WEB_TREE_SITTER_CJS = requireFromRoot.resolve('web-tree-sitter');

function standaloneCjsResolvePlugin(): Plugin {
  return {
    name: 'orchtopus-standalone-cjs-resolve',
    enforce: 'pre',
    resolveId(id) {
      // web-tree-sitter's ESM entry relies on createRequire(import.meta.url), which fails in CJS.
      if (id === 'web-tree-sitter') return WEB_TREE_SITTER_CJS;
      if (BUILTIN_SET.has(id) && !id.startsWith('node:')) {
        return { id: `node:${id}`, external: true };
      }
      return null;
    },
    transform(code, id) {
      if (id !== WEB_TREE_SITTER_CJS) return null;
      return code
        .replaceAll('require("fs")', 'require("node:fs")')
        .replaceAll('import("fs/promises")', 'import("node:fs/promises")');
    },
  };
}

/**
 * Bundles one entry into a single CommonJS file that needs only Node built-ins.
 * A second input of the main build would share chunks with index.js, and the hook helper is
 * copied alone into <data>\bin\, so it gets its own build.
 */
export async function buildStandaloneCjs(options: StandaloneBundleOptions): Promise<void> {
  await build({
    configFile: false,
    logLevel: 'warn',
    plugins: [standaloneCjsResolvePlugin()],
    build: {
      outDir: dirname(options.outFile),
      emptyOutDir: false,
      target: 'node24',
      minify: false,
      sourcemap: false,
      copyPublicDir: false,
      lib: {
        entry: options.entry,
        formats: ['cjs'],
        fileName: () => basename(options.outFile),
      },
      rolldownOptions: {
        external: NODE_BUILTINS,
        output: { codeSplitting: false },
      },
    },
  });
}

/** Runs buildStandaloneCjs after each main build (also in dev watch mode). */
export function standaloneBundlePlugin(options: StandaloneBundleOptions): Plugin {
  return {
    name: 'orchtopus-standalone-bundle',
    apply: 'build',
    async closeBundle() {
      await buildStandaloneCjs(options);
    },
  };
}
