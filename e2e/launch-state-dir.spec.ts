import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { closeApp, launchApp } from './launch';

test('the stateDir option gives the app a state folder of its own and cleanup removes it', async () => {
  const launched = await launchApp({ stateDir: true });
  try {
    expect(launched.stateDir).not.toBe(launched.dataDir);
    await expect.poll(() => existsSync(join(launched.stateDir, 'state.db'))).toBe(true);
    expect(existsSync(join(launched.dataDir, 'state.db'))).toBe(false);
  } finally {
    await closeApp(launched.app);
    launched.cleanup();
  }
  expect(existsSync(launched.stateDir)).toBe(false);
  expect(existsSync(launched.dataDir)).toBe(false);
});
