// The start finishes in the background: after the renderer shows "API connected", routes declared
// `beforeReady: '503'` still answer 503 until the app is ready. A test that calls such a route
// itself waits here first.
import { expect, type Page } from '@playwright/test';
import type { AppSnapshot } from '../../src/shared/api-types';
import type { PreloadApi } from '../../src/shared/preload-api';

const READY_TIMEOUT_MS = 30_000;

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
          // `/v1/state` is open before ready, so an error status is a fault, not "not yet".
          if (!res.ok) throw new Error(`GET /v1/state: ${String(res.status)}`);
          return ((await res.json()) as Pick<AppSnapshot, 'ready'>).ready;
        }),
      {
        timeout: READY_TIMEOUT_MS,
        message: `the app did not report ready within ${String(READY_TIMEOUT_MS / 1000)} s`,
      },
    )
    .toBe(true);
}
