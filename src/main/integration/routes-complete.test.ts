// Every route of the table is served by the running app (the reverse of Task 4's check, which
// refuses a served route that is not in the table), and the notification reset route reaches
// resetRegistration (spec 4.5).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../shared/capabilities';
import { buildAppAssets, createAppRig, type AppAssets, type AppRig } from './testing';

const calls = vi.hoisted(() => ({ reset: [] as { closeToasts: boolean; markReset: boolean }[] }));

vi.mock('../notify/registration', async (importOriginal) => {
  const real = await importOriginal<typeof import('../notify/registration')>();
  return {
    ...real,
    resetRegistration: (...args: Parameters<typeof real.resetRegistration>) => {
      calls.reset.push({
        closeToasts: typeof args[0].closeToasts === 'function',
        markReset: typeof args[0].markReset === 'function',
      });
      return real.resetRegistration(...args);
    },
  };
});

let assets: AppAssets;
let rig: AppRig;

beforeAll(async () => {
  assets = await buildAppAssets();
}, 120_000);

afterAll(() => {
  assets.dir.remove();
});

beforeEach(async () => {
  calls.reset.length = 0;
  rig = await createAppRig(assets);
});

afterEach(async () => {
  await rig.close();
});

describe('routes complete', { timeout: 120_000 }, () => {
  it('every ROUTES entry has a handler', async () => {
    const app = await rig.start();
    const served = new Set(app.api.servedRoutes());
    const missing = ROUTES.map((r) => `${r.method} ${r.path}`).filter((key) => !served.has(key));
    expect(missing).toEqual([]);
  });

  it('POST /v1/notifications/reset calls resetRegistration', async () => {
    const tools: string[][] = [];
    const app = await rig.start({
      registration: {
        packaged: false,
        startMenuDir: rig.fake.root,
        systemRoot: process.env['SystemRoot'] ?? 'C:\\Windows',
        readShortcut: () => ({}),
        runTool: (_file, args) => {
          tools.push(args);
          return Promise.resolve({ code: 0, output: '' });
        },
        listDir: () => Promise.resolve([]),
        removeFile: () => Promise.resolve(),
      },
    });
    const res = await fetch(`http://127.0.0.1:${String(app.api.port)}/v1/notifications/reset`, {
      // As the renderer's client sends it: every POST carries a JSON body.
      method: 'POST',
      headers: { authorization: `Bearer ${app.api.token()}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls.reset).toEqual([{ closeToasts: true, markReset: true }]);
    expect(tools[0]?.[0]).toBe('delete');
  });
});
