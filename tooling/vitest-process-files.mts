// Test files that start child processes (git, node-pty, fake-claude, bundlers).
// They run in the `process` Vitest project with a low worker cap; everything else
// runs in the `unit` project. tooling/vitest-projects.test.ts keeps this list honest.
export const processTestFiles: readonly string[] = [
  'src/hook-helper/index.test.ts',
  'src/main/adapter/attach-terminal.test.ts',
  'src/main/adapter/background-adapter.test.ts',
  'src/main/adapter/terminals.test.ts',
  'src/main/adapter/testing.test.ts',
  'src/main/api/routes/projects.test.ts',
  'src/main/api/token-file.test.ts',
  'src/main/claude/agents.test.ts',
  'src/main/claude/cli.test.ts',
  'src/main/git/git.test.ts',
  'src/main/git/repo-info.test.ts',
  'src/main/git/worktrees.test.ts',
  'src/main/hooks/launcher.test.ts',
  'src/main/process/spawn-table.test.ts',
  'src/main/process/spawn.test.ts',
  'src/main/projects/detect.test.ts',
  'src/main/projects/project-service.test.ts',
  'src/main/projects/setup-check.test.ts',
  'src/main/sessions/session-service.test.ts',
  'src/main/spool/import.test.ts',
  'src/main/startup.test.ts',
  'tooling/fake-claude/cli.test.ts',
  'tooling/pre-push.test.ts',
  'tooling/standalone-bundle-plugin.test.ts',
];
