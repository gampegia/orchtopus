// The version gate before every session start and resume (spec 2.7; M2 plan, Global
// Constraints): an older Claude Code blocks the start with a plain reason and the update
// command. Orchtopus never updates Claude Code itself.
import { assertSupportedClaudeVersion } from '../../shared/claude-version';

/** Reads the installed version and returns it, or throws `ClaudeVersionError`. */
export async function gateClaudeVersion(
  readVersion: () => Promise<string | null>,
): Promise<string> {
  const version = await readVersion();
  assertSupportedClaudeVersion(version);
  // assertSupportedClaudeVersion refuses null, so the version is a string here.
  return version as string;
}
