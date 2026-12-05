// Finds and runs the claude CLI. Always an argument array (never a shell) and
// the clean child environment, both through the spawn registry. Orchtopus never updates Claude Code; an old or
// missing CLI only blocks session starts with a message.
import { homedir } from 'node:os';
import { compareVersions, MIN_CLAUDE_VERSION } from '../../shared/claude-version';
import { findExeOnPath, pathOf } from '../exe-on-path';
import { spawnFile } from '../process/spawn';

export interface ClaudeCommand {
  command: string;
  prefixArgs: readonly string[];
}

export interface ClaudeResult {
  /** Exit code, or null when the process was killed (timeout). */
  code: number | null;
  stdout: string;
  stderr: string;
}

export const CLAUDE_COMMAND_ENV = 'ORCHTOPUS_CLAUDE_COMMAND';
const VERSION_TIMEOUT_MS = 10_000;

export class ClaudeSpawnError extends Error {
  constructor(readonly command: string) {
    super('Claude Code could not be started.');
    this.name = 'ClaudeSpawnError';
  }
}

function parseOverride(raw: string): ClaudeCommand {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = null;
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((v): v is string => typeof v === 'string') ||
    value[0] === ''
  ) {
    throw new Error(`${CLAUDE_COMMAND_ENV} must be a JSON array [command, ...args].`);
  }
  const [command = '', ...prefixArgs] = value;
  return { command, prefixArgs };
}

/**
 * The dev override (unpackaged only), else the first claude.exe in an absolute PATH entry of
 * `env`; null when none is found.
 */
export function resolveClaudeCommand(input: {
  env: NodeJS.ProcessEnv;
  packaged: boolean;
  find?: (name: string, pathValue: string) => string | null;
}): ClaudeCommand | null {
  const override = input.env[CLAUDE_COMMAND_ENV];
  if (!input.packaged && override !== undefined && override !== '') {
    return parseOverride(override);
  }
  const find = input.find ?? findExeOnPath;
  const exe = find('claude', pathOf(input.env));
  return exe === null ? null : { command: exe, prefixArgs: [] };
}

export async function runClaude(
  cmd: ClaudeCommand,
  args: readonly string[],
  opts: { cwd: string; timeoutMs: number },
): Promise<ClaudeResult> {
  const outcome = await spawnFile('claude', {
    file: cmd.command,
    args: [...cmd.prefixArgs, ...args],
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  switch (outcome.kind) {
    case 'exit':
      return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr };
    case 'timeout':
      return { code: null, stdout: outcome.stdout, stderr: outcome.stderr };
    case 'not-found':
    case 'failed':
      throw new ClaudeSpawnError(cmd.command);
  }
}

/** The leading `x.y.z` of `claude --version` output, or null. */
export function parseClaudeVersion(stdout: string): string | null {
  return /^(\d+\.\d+\.\d+)/.exec(stdout.trim())?.[1] ?? null;
}

export async function readClaudeVersion(
  cmd: ClaudeCommand,
): Promise<{ version: string | null; supported: boolean }> {
  let version: string | null = null;
  try {
    const res = await runClaude(cmd, ['--version'], {
      cwd: homedir(),
      timeoutMs: VERSION_TIMEOUT_MS,
    });
    if (res.code === 0) version = parseClaudeVersion(res.stdout);
  } catch {
    version = null;
  }
  return {
    version,
    supported: version !== null && compareVersions(version, MIN_CLAUDE_VERSION) >= 0,
  };
}
