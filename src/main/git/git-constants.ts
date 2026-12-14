// Shared git constants and error classes, extracted from git.ts so runner.ts and git.ts have
// zero circular dependencies.
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;

/** Config passed before every subcommand. An empty core.askPass keeps a configured helper from running. */
export const GIT_CONFIG_ARGS = ['-c', 'core.longpaths=true', '-c', 'core.askPass='] as const;

export class GitMissingError extends Error {
  constructor() {
    super('Git was not found. Install Git for Windows and make sure `git` is on the PATH.');
    this.name = 'GitMissingError';
  }
}

export class FolderMissingError extends Error {
  constructor(readonly folder: string) {
    super('The folder does not exist.');
    this.name = 'FolderMissingError';
  }
}
