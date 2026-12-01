// The Claude Code version floor of Orchtopus sessions (EV-H10; M2 plan, Global Constraints).
// Shared so the UI can name it. The floor is written here once; a test fails when another
// source file writes it as a literal.

/**
 * The oldest version an Orchtopus session starts on: M2 writes `PreSkillShellCommand` and relies
 * on the guard order observed on this version (spec 2.1, 2.3).
 */
export const MIN_CLAUDE_VERSION = '2.1.332';

/** The command that updates Claude Code (`claude update --help`, observed on the floor version). */
export const CLAUDE_UPDATE_COMMAND = 'claude update';

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

/** A session start refused because of the Claude Code version; the message is one line. */
export class ClaudeVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeVersionError';
  }
}

/** The one-line refusal for a version below the floor, or for an unknown version. */
export function claudeVersionRefusal(version: string | null): string {
  if (version === null) {
    return `The Claude Code version could not be read; Orchtopus sessions need ${MIN_CLAUDE_VERSION} or newer. Update it with: ${CLAUDE_UPDATE_COMMAND}`;
  }
  return `Claude Code ${version} is older than ${MIN_CLAUDE_VERSION}, the minimum for Orchtopus sessions. Update it with: ${CLAUDE_UPDATE_COMMAND}`;
}

/** Throws `ClaudeVersionError` unless `version` is the floor or newer. */
export function assertSupportedClaudeVersion(version: string | null): void {
  if (version === null || compareVersions(version, MIN_CLAUDE_VERSION) < 0) {
    throw new ClaudeVersionError(claudeVersionRefusal(version));
  }
}
