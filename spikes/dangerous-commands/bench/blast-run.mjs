// Times the read-only blast-radius probes against the scratch repo in %TEMP%\orchtopus-research-danger.
import { join } from 'node:path';
import { measureTree, resetHard, clean, forcePush } from '../blast.mjs';
const repo = join(process.env.TEMP, 'orchtopus-research-danger', 'acme-app');
const time = async (name, fn) => {
  const t = performance.now();
  const r = await fn();
  console.log(
    name,
    `${(performance.now() - t).toFixed(0)} ms`,
    JSON.stringify({ ...r, sample: r.sample?.slice(0, 2) }),
  );
};
await time('rm -rf src (20,000 files)', () => measureTree(join(repo, 'src')));
await time('rm -rf src, 100 ms budget', () =>
  measureTree(join(repo, 'src'), { deadline: Date.now() + 100 }),
);
await time('git reset --hard', () => resetHard(repo));
await time('git reset --hard HEAD~1', () => resetHard(repo, 'HEAD~1'));
await time('git clean -fdx', () => clean(repo, ['-fdx']));
await time('git push --force origin main', () => forcePush(repo, 'origin', 'main'));
await time('git push --force origin feature (never fetched)', () =>
  forcePush(repo, 'origin', 'feature'),
);
