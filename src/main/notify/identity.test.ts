import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  configureNotificationIdentity,
  DEV_AUMID,
  DEV_CLSID,
  notificationIdentity,
  PROD_AUMID,
  PROD_CLSID,
} from './identity';

type Call = [name: string, value: string];

function fakeApp(options: { packaged: boolean; ready?: boolean; throwOnClsid?: boolean }) {
  const calls: Call[] = [];
  return {
    calls,
    app: {
      isPackaged: options.packaged,
      isReady: () => options.ready ?? false,
      setAppUserModelId: (id: string) => {
        calls.push(['aumid', id]);
      },
      setToastActivatorCLSID: (id: string) => {
        if (options.throwOnClsid === true) throw new Error('bad clsid');
        calls.push(['clsid', id]);
      },
    },
  };
}

describe('notificationIdentity', () => {
  it('uses the production AUMID and CLSID when packaged', () => {
    expect(notificationIdentity(true)).toEqual({ aumid: PROD_AUMID, clsid: PROD_CLSID });
    expect(PROD_AUMID).toBe('app.orchtopus.desktop');
  });

  it('uses the dev pair when unpackaged, and the two pairs differ', () => {
    expect(notificationIdentity(false)).toEqual({ aumid: DEV_AUMID, clsid: DEV_CLSID });
    expect(DEV_AUMID).toBe('app.orchtopus.desktop.dev');
    expect(DEV_AUMID).not.toBe(PROD_AUMID);
    expect(DEV_CLSID).not.toBe(PROD_CLSID);
  });

  it('keeps the CLSIDs in the brace-wrapped canonical form Electron prefers', () => {
    for (const clsid of [PROD_CLSID, DEV_CLSID]) {
      expect(clsid).toMatch(/^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/);
    }
  });
});

describe('configureNotificationIdentity', () => {
  it('sets the production identity for a packaged app, the AUMID before the CLSID', () => {
    const { app, calls } = fakeApp({ packaged: true });
    configureNotificationIdentity(app, () => undefined);
    expect(calls).toEqual([
      ['aumid', PROD_AUMID],
      ['clsid', PROD_CLSID],
    ]);
  });

  it('sets the dev identity for an unpackaged app', () => {
    const { app, calls } = fakeApp({ packaged: false });
    configureNotificationIdentity(app, () => undefined);
    expect(calls).toEqual([
      ['aumid', DEV_AUMID],
      ['clsid', DEV_CLSID],
    ]);
  });

  it('logs once and does nothing after the app is ready', () => {
    const { app, calls } = fakeApp({ packaged: true, ready: true });
    const logs: string[] = [];
    configureNotificationIdentity(app, (message) => logs.push(message));
    expect(calls).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it('logs and does not throw when Electron refuses the CLSID', () => {
    const { app } = fakeApp({ packaged: true, throwOnClsid: true });
    const logs: string[] = [];
    expect(() => {
      configureNotificationIdentity(app, (message) => logs.push(message));
    }).not.toThrow();
    expect(logs).toHaveLength(1);
  });
});

describe('main entry wiring', () => {
  // index.ts needs Electron, so this pins the order in its source.
  const source = readFileSync(join(import.meta.dirname, '..', 'index.ts'), 'utf8');

  it('configures the identity above whenReady', () => {
    const configure = source.indexOf('configureNotificationIdentity(');
    const ready = source.indexOf('.whenReady()');
    expect(configure).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(-1);
    expect(configure).toBeLessThan(ready);
  });

  it('registers handleActivation before the services start', () => {
    const handler = source.indexOf('Notification.handleActivation(');
    const start = source.indexOf('await startServices()');
    expect(handler).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(-1);
    expect(handler).toBeLessThan(start);
  });
});
