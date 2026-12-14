import { configDefaults, defineConfig } from 'vitest/config';
import { processTestFiles } from './tooling/vitest-process-files.mts';

// Process-spawning tests run in their own project with a low worker cap so
// git, node-pty and fake-claude children do not starve each other on Windows.
const processWorkers = 2;

// Many tests spawn git, node-pty or other child processes. On Windows under
// parallel load these routinely exceed the 5 s default, so the limit is raised
// once here instead of per test.
const timeouts = { testTimeout: 30_000, hookTimeout: 30_000 };

export default defineConfig({
  test: {
    // Root globalSetup runs once per run and is not inherited by inline projects.
    // It sets GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM in this process; workers of
    // both projects inherit that environment, so every git child is isolated.
    globalSetup: ['src/main/test-helpers/git-isolation.global-setup.ts'],
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.{ts,tsx}', 'tooling/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...processTestFiles],
          environment: 'node',
          ...timeouts,
        },
      },
      {
        extends: true,
        test: {
          name: 'process',
          include: [...processTestFiles],
          environment: 'node',
          maxWorkers: processWorkers,
          // Vitest throws when two projects with different maxWorkers share a group, which
          // breaks any run that mixes both (bare `vitest run`, a directory, watch, IDE).
          // Group 1 runs after the unit project (group 0), each with its own cap.
          sequence: { groupOrder: 1 },
          ...timeouts,
        },
      },
    ],
  },
});
