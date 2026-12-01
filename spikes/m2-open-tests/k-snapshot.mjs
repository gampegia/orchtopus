// Usage: node k-snapshot.mjs save | diff
// save: store the hashes of the user files in <scratch>\snapshot.json. diff: compare now with the stored ones.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diffSnapshots, kdir, snapshot } from './k-lib.mjs';

const file = join(kdir('.'), 'snapshot.json');
if (process.argv[2] === 'save') {
  writeFileSync(file, JSON.stringify(snapshot(), null, 2));
  console.log(`saved ${file}`);
} else {
  const d = diffSnapshots(JSON.parse(readFileSync(file, 'utf8')), snapshot());
  console.log(
    d.length
      ? d.join('\n')
      : 'no difference (settings.json, repo settings, dev-mods, ~/.claude.json keys)',
  );
}
