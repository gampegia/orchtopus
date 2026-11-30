// Shared paths and helpers for the mods-guard spike. Everything a run writes lives in
// <scratch> = %TEMP%\orchtopus-spike-modsguard (settings, mod copies, logs). Sessions run in the
// M1 test project %TEMP%\orchtopus-spike\acme-app, which Claude Code already trusts (a --bg
// session and a session-written mod need a trusted folder).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths as m1Paths } from '../m1-claude-code/lib/common.mjs';
import { assertLocalRemotes, childEnv } from '../mods-vs-hooks/lib.mjs';

export {
  appendJsonl,
  claudeExe,
  ensureDir,
  fwd,
  parseArgs,
  readJsonl,
  scrub,
} from '../m1-claude-code/lib/common.mjs';
export { assertLocalRemotes };

export const HERE = resolve(dirname(fileURLToPath(import.meta.url)));
const ROOT = process.env.ORCH_MODSGUARD_ROOT ?? join(tmpdir(), 'orchtopus-spike-modsguard');

export const paths = {
  repo: m1Paths.repo,
  root: ROOT,
  settings: join(ROOT, 'settings'),
  plugins: join(ROOT, 'plugins'),
  logs: join(ROOT, 'logs'),
  hookLog: join(ROOT, 'logs', 'hooks.jsonl'),
  guardLog: join(ROOT, 'logs', 'guard.jsonl'),
  standinLog: join(ROOT, 'logs', 'standin.jsonl'),
  holdPolicy: join(ROOT, 'hold-policy.json'),
  token: join(ROOT, 'token.txt'),
  started: join(ROOT, 'logs', 'started.jsonl'),
  backup: join(ROOT, 'backup'),
};

export const STANDIN_PORT = Number(process.env.ORCH_MODSGUARD_PORT ?? 47641);

/** Settings hook stand-in for the PR block (runs after the mods' tool.call chain). */
export const PR_PROBE = /ORCH_PROBE_PR|gh pr create/;

/**
 * The child environment: the M1 clean env without gh/glab overrides. `marker` adds the
 * variables only Orchtopus would set, which switch the guard mod from passive to active.
 */
export function sessionEnv({ marker = false, layers } = {}) {
  const env = Object.fromEntries(
    Object.entries(childEnv()).filter(([k]) => !k.startsWith('ORCHTOPUS_')),
  );
  if (marker) {
    env.ORCHTOPUS_GUARD_URL = `http://127.0.0.1:${STANDIN_PORT}`;
    env.ORCHTOPUS_GUARD_TOKEN = readToken();
  }
  if (layers) env.ORCHTOPUS_GUARD_LAYERS = layers;
  return env;
}

export function readToken() {
  if (!existsSync(paths.token)) {
    mkdirSync(ROOT, { recursive: true });
    writeFileSync(paths.token, randomBytes(16).toString('hex'));
  }
  return readFileSync(paths.token, 'utf8').trim();
}
