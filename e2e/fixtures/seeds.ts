// The secrets the sweep plants (plan Task 21). Each one is joined from random pieces at run
// time, so no literal in this file looks like a secret to gitleaks and no two runs share one.
// Every seed is far above the redaction helper's length floor, and none appears in any other.
import { randomBytes } from 'node:crypto';

export interface Seeds {
  /** In the first prompt: `API_TOKEN=<prompt>`. */
  prompt: string;
  /** In a danger command: `Authorization: Bearer <danger>`. */
  danger: string;
  /** In a permission command: `password=<permission>`. */
  permission: string;
}

/** One seed: a label and three random parts, joined. */
function seed(label: string): string {
  const parts = [label, randomBytes(6).toString('hex'), randomBytes(6).toString('hex')];
  return parts.join('-') + randomBytes(5).toString('hex');
}

export function makeSeeds(): Seeds {
  return { prompt: seed('prompt'), danger: seed('danger'), permission: seed('perm') };
}

export function seedList(seeds: Seeds): string[] {
  return [seeds.prompt, seeds.danger, seeds.permission];
}
