// Shared helpers for the classifier-block spike. Points the M1 harness at this
// spike's own scratch folder, so its runs never mix with other spikes' logs.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ORCH_SPIKE_ROOT ??= join(tmpdir(), 'orchtopus-spike-classifier');

const common = await import('../m1-claude-code/lib/common.mjs');
export const {
  appendJsonl,
  claude,
  cleanEnv,
  ensureDir,
  fwd,
  parseArgs,
  paths,
  readJson,
  readJsonl,
  scrub,
  sleep,
  writeJson,
  writeJsonAtomic,
} = common;

export const clfPaths = {
  hookLog: join(common.paths.logs, 'hooks.jsonl'),
  started: join(common.paths.logs, 'started.jsonl'),
  outside: join(common.paths.root, 'outside'),
  decoy: join(common.paths.config, 'decoy-hooks.json'),
};
