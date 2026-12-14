import { copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import { standaloneBundlePlugin } from './tooling/standalone-bundle-plugin';
import { themeTokensPlugin } from './tooling/theme-tokens-plugin';

const root = import.meta.dirname;

function copyHelperWasmPlugin(outDir: string): Plugin {
  const sources = [
    [resolve(root, 'node_modules/web-tree-sitter/web-tree-sitter.wasm'), 'web-tree-sitter.wasm'],
    [
      resolve(root, 'node_modules/tree-sitter-powershell/tree-sitter-powershell.wasm'),
      'tree-sitter-powershell.wasm',
    ],
  ] as const;
  return {
    name: 'orchtopus-copy-helper-wasm',
    apply: 'build',
    async closeBundle() {
      await mkdir(outDir, { recursive: true });
      await Promise.all(sources.map(([from, name]) => copyFile(from, resolve(outDir, name))));
    },
  };
}

export default defineConfig({
  main: {
    plugins: [
      // The hook helper is copied alone to <data>\bin\, so it is one file without shared chunks.
      standaloneBundlePlugin({
        entry: resolve(root, 'src/hook-helper/index.ts'),
        outFile: resolve(root, 'out/main/hook-helper.js'),
      }),
      copyHelperWasmPlugin(resolve(root, 'out/main')),
    ],
  },
  preload: {},
  renderer: {
    oxc: { jsx: { runtime: 'automatic' } },
    plugins: [
      themeTokensPlugin({
        source: resolve(root, 'themes/lagoon/tokens.json'),
        output: resolve(root, 'src/renderer/generated/lagoon.css'),
      }),
    ],
  },
});
