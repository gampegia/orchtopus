import js from '@eslint/js';
import prettier from 'eslint-config-prettier/flat';
import reactHooks from 'eslint-plugin-react-hooks';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Child processes start in one module (spec 5.6); everything else calls spawnFile.
const SPAWN_MESSAGE = 'use spawnFile from src/main/process/spawn.ts';
const CHILD_PROCESS_PATHS = ['node:child_process', 'child_process'].map((name) => ({
  name,
  message: `Do not import ${name}: ${SPAWN_MESSAGE}.`,
}));
const NODE_PTY_PATHS = [
  {
    name: 'node-pty',
    message: `node-pty is allowed only in src/main/adapter/attach-terminal.ts; for any other child process ${SPAWN_MESSAGE}.`,
  },
];
// Tests and their fixtures may start processes (they are checked by the vitest project split).
const TEST_FILES = ['**/*.test.ts', 'src/**/test-helpers/**'];
const SPAWN_MODULE = 'src/main/process/spawn.ts';
const PTY_MODULE = 'src/main/adapter/attach-terminal.ts';
// Legacy callers of node:child_process, removed from this list by Task 20b: token-file.ts (M1),
// acl.ts (Task 4 moves the icacls call there) and registration.ts (Task 15's reg.exe call).
// runner.ts takes an injected exec and needs no entry.
const LEGACY_CHILD_PROCESS = [
  'src/main/api/token-file.ts',
  'src/main/api/acl.ts',
  'src/main/notify/registration.ts',
];

export default defineConfig([
  globalIgnores([
    'out/',
    'dist/',
    'release/',
    'coverage/',
    'playwright-report/',
    'test-results/',
    'docs/',
    '.claude/',
    '.worktrees/',
    '.superpowers/',
    'src/renderer/generated/',
  ]),
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.web.json', './tsconfig.e2e.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['**/*.{js,cjs}'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
  // no-restricted-imports is one rule, so each file gets exactly one block: the last matching
  // block replaces the options of the earlier ones.
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: [...TEST_FILES, SPAWN_MODULE, PTY_MODULE, ...LEGACY_CHILD_PROCESS],
    rules: {
      'no-restricted-imports': ['error', { paths: [...CHILD_PROCESS_PATHS, ...NODE_PTY_PATHS] }],
    },
  },
  {
    files: [PTY_MODULE],
    rules: { 'no-restricted-imports': ['error', { paths: CHILD_PROCESS_PATHS }] },
  },
  {
    files: [SPAWN_MODULE, ...LEGACY_CHILD_PROCESS],
    rules: { 'no-restricted-imports': ['error', { paths: NODE_PTY_PATHS }] },
  },
  prettier,
]);
