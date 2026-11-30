// Test preload (node --import): makes fs.renameSync throw EPERM, like a busy target on Windows.
// FAKE_RENAME=equal first copies the file over the target, as a parallel installer would.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const mode = process.env.FAKE_RENAME;

fs.renameSync = (from, to) => {
  if (mode === 'equal') fs.copyFileSync(from, to);
  const error = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`);
  error.code = 'EPERM';
  throw error;
};
syncBuiltinESMExports();
