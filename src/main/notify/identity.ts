// The Windows notification identity (research EV-N2): an AppUserModelID and a toast activator
// CLSID, set before the app is ready so Electron writes the Start Menu shortcut and the HKCU COM
// registration with them. Dev runs use their own pair, so they never take over an installed
// app's registration.
import type { App } from 'electron';

export const PROD_AUMID = 'app.orchtopus.desktop';
export const DEV_AUMID = 'app.orchtopus.desktop.dev';
// Fixed, made once with crypto.randomUUID(). Changing one orphans the registration of every
// installed copy, so they are never regenerated.
export const PROD_CLSID = '{290A3FAD-87B7-4E0B-912D-60DD64FF4ED7}';
export const DEV_CLSID = '{07245ECA-2111-4236-8DAC-DDD0B3BE0179}';

export interface NotificationIdentity {
  aumid: string;
  clsid: string;
}

/** The identity of a packaged (production) or unpackaged (dev) run. */
export function notificationIdentity(packaged: boolean): NotificationIdentity {
  return packaged
    ? { aumid: PROD_AUMID, clsid: PROD_CLSID }
    : { aumid: DEV_AUMID, clsid: DEV_CLSID };
}

/** Must run before `app.whenReady()`: after that Electron has already registered a random CLSID. */
export function configureNotificationIdentity(
  app: Pick<App, 'isPackaged' | 'isReady' | 'setAppUserModelId' | 'setToastActivatorCLSID'>,
  log: (message: string) => void,
): void {
  if (app.isReady()) {
    log('Notification identity not set: the app is already ready. Toasts may not reach Orchtopus.');
    return;
  }
  const identity = notificationIdentity(app.isPackaged);
  try {
    // The AUMID first: the shortcut Electron writes carries both.
    app.setAppUserModelId(identity.aumid);
    app.setToastActivatorCLSID(identity.clsid);
  } catch (error: unknown) {
    log(`Notification identity not set: ${error instanceof Error ? error.message : String(error)}`);
  }
}
