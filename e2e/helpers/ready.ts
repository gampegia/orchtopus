// The start finishes in the background: after the renderer shows "API connected", routes declared
// `beforeReady: '503'` still answer 503 until the app is ready. A test that calls such a route
// itself waits here first.
import { expect, type Page } from '@playwright/test';
import type { PreloadApi } from '../../src/shared/preload-api';

export async function waitForReady(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const bridge = (window as unknown as { orchtopus: PreloadApi }).orchtopus;
          const { baseUrl, token } = await bridge.connection();
          const res = await fetch(`${baseUrl}/v1/state`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          return res.ok && ((await res.json()) as { ready: boolean }).ready;
        }),
      { timeout: 30_000 },
    )
    .toBe(true);
}
