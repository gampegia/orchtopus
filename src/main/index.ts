import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  Notification,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
} from 'electron';
import { APP_ORIGIN, APP_SCHEME } from '../shared/app-origin';
import { IPC_OPEN_CASE, IPC_QUIT_REQUESTED } from '../shared/preload-api';
import { DEFAULT_API_PORT, type ApiServer } from './api/server';
import { buildingBlocksDir } from './base-setup/building-blocks';
import { claudeConfigPaths } from './claude/claude-home';
import { resolveClaudeCommand, type ClaudeCommand } from './claude/cli';
import { APP_SCHEME_PRIVILEGES, createAppProtocolHandler } from './app-protocol';
import { resolveDataPaths } from './data-folder';
import { registerIpc } from './ipc';
import { loadRenderer, resolveRendererTarget } from './load-renderer';
import { openLogFile, type LogFile } from './log-file';
import { createActivationRouter } from './notify/activation';
import { configureNotificationIdentity } from './notify/identity';
import { isWindowFocused } from './notify/rules';
import { createQuitGate, isRendererUsable } from './quit-gate';
import { denyAllPermissions, hardenWebContents } from './security';
import {
  focusMainWindow as bringWindowForward,
  showMainWindow,
  withBackgroundWindowOptions,
} from './show-window';
import { runStartup, type RunningApp } from './startup';
import { describeStartupFailure, showStartupFailure } from './startup-failure';
import { createMainWindowOptions, pageBackgroundColor, titleBarOverlay } from './window-options';

// Opened once the instance lock is taken (a second instance must not rotate the log).
let logFile: LogFile | null = null;
// The API token, known once the API listens; the log never holds it.
let apiToken: string | null = null;

const warn = (message: string): void => {
  console.warn(message);
  logFile?.log(message);
};

// Before any child process: without it libuv looks for a bare command (git, where) in the
// child's working folder first, so a repository with git.exe at its top would run that file.
// libuv reads it from this process; setting it only in a child's env does not help.
process.env['NoDefaultCurrentDirectoryInExePath'] = '1';

app.enableSandbox();
// Must run before the app is ready.
protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);

// All Orchtopus files live in the data folder, Electron's own profile included.
const paths = resolveDataPaths({ env: process.env, appData: app.getPath('appData') });
app.setPath('userData', paths.electronUserData);

// One instance per data folder (the lock lives in userData, so it is taken after setPath). A
// second instance would open the same state.db, attach the same PTYs and overwrite api.json.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.exit(0);
else {
  logFile = openLogFile(paths.logsDir, {
    now: () => new Date(),
    secrets: () => (apiToken === null ? [] : [apiToken]),
  });
}

// Before the app is ready: Electron writes the toast shortcut and COM registration with these.
if (primaryInstance) configureNotificationIdentity(app, warn);

const renderer = resolveRendererTarget({
  packaged: app.isPackaged,
  rendererUrl: process.env['ELECTRON_RENDERER_URL'],
  warn,
});
// Browser origins allowed to call the local API and the IPC handlers.
const allowedOrigins = renderer.devServer ? [APP_ORIGIN, renderer.origin] : [APP_ORIGIN];

app.on('web-contents-created', (_event, contents) => {
  hardenWebContents(
    contents,
    { startupUrl: renderer.url, allowReloadNavigation: renderer.devServer },
    warn,
  );
});

let running: RunningApp | null = null;
let mainWindow: BrowserWindow | null = null;

// A window close goes through the gate: the renderer shows the quit sheet when cases wait.
const quitGate = createQuitGate({
  rendererAlive: () => {
    const window = mainWindow;
    return window !== null && !window.isDestroyed() && isRendererUsable(window.webContents);
  },
  askRenderer: () => {
    mainWindow?.webContents.send(IPC_QUIT_REQUESTED);
  },
  quit: () => {
    app.quit();
  },
});

function focusMainWindow(): void {
  bringWindowForward(mainWindow, process.env);
}

// A second start brings the running window to the front instead.
app.on('second-instance', focusMainWindow);

// A toast click: show the window and leave the target in one slot for the renderer. A click that
// arrives before the window exists, or before the page listens, waits there until it is taken.
const activation = createActivationRouter({
  showWindow: focusMainWindow,
  notifyRenderer: () => {
    const window = mainWindow;
    if (window !== null && !window.isDestroyed() && isRendererUsable(window.webContents)) {
      window.webContents.send(IPC_OPEN_CASE);
    }
  },
  log: warn,
});

function createMainWindow(): void {
  const window = new BrowserWindow(
    withBackgroundWindowOptions(
      createMainWindowOptions({
        preloadPath: join(__dirname, '../preload/index.js'),
        dark: nativeTheme.shouldUseDarkColors,
        devTools: !app.isPackaged,
      }),
      process.env,
      screen.getAllDisplays(),
    ),
  );
  mainWindow = window;
  window.once('ready-to-show', () => {
    showMainWindow(window, process.env);
  });

  // Keep the native background (seen while resizing or reloading) and the window controls in
  // step with the OS mode.
  const updateBackground = (): void => {
    const dark = nativeTheme.shouldUseDarkColors;
    window.setBackgroundColor(pageBackgroundColor(dark));
    window.setTitleBarOverlay(titleBarOverlay(dark));
  };
  nativeTheme.on('updated', updateBackground);
  window.on('close', (event) => {
    quitGate.onClose(event);
  });
  // Windows logoff and shutdown never wait for the sheet.
  window.on('query-session-end', () => {
    quitGate.allowClose();
  });
  window.on('session-end', () => {
    quitGate.allowClose();
  });
  window.on('closed', () => {
    nativeTheme.off('updated', updateBackground);
    if (mainWindow === window) mainWindow = null;
  });

  loadRenderer(window, renderer.url, warn).catch((error: unknown) => {
    console.error('Failed to load the renderer:', error);
    app.exit(1);
  });
}

function registerConnectionIpc(server: ApiServer): void {
  registerIpc({
    ipcMain,
    pickFolder: async (event) => {
      const options = { properties: ['openDirectory' as const] };
      const window = BrowserWindow.fromWebContents(event.sender);
      const result = await (window === null
        ? dialog.showOpenDialog(options)
        : dialog.showOpenDialog(window, options));
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    allowedOrigins,
    quitGate,
    takePendingCase: () => activation.takePending(),
    connection: () => ({
      baseUrl: `http://127.0.0.1:${String(server.port)}`,
      token: server.token(),
    }),
    log: warn,
  });
}

/** The claude command, or null when none is found (session starts are then blocked). */
function findClaude(): ClaudeCommand | null {
  try {
    return resolveClaudeCommand({ env: process.env, packaged: app.isPackaged });
  } catch (error: unknown) {
    warn(`Claude Code command: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function startServices(): Promise<void> {
  running = await runStartup({
    paths,
    hookSource: { exePath: process.execPath, helperBundle: join(__dirname, 'hook-helper.js') },
    // `npm run build:guard` writes the guard next to the main bundle (out/guard-mod/hooks).
    guardBuildDir: join(__dirname, '../guard-mod/hooks'),
    claude: findClaude(),
    buildingBlocksDir: buildingBlocksDir(app.isPackaged, process.resourcesPath, app.getAppPath()),
    claudePaths: claudeConfigPaths(process.env, homedir()),
    env: process.env,
    appVersion: app.getVersion(),
    allowedOrigins,
    preferredPort: DEFAULT_API_PORT,
    shell: {
      openPath: (path) => shell.openPath(path),
      openExternal: (url) => shell.openExternal(url),
    },
    log: warn,
    notifications: {
      Notification,
      windows: () =>
        BrowserWindow.getAllWindows().map((window) => ({ focused: isWindowFocused(window) })),
    },
    powerMonitor,
    registration: {
      packaged: app.isPackaged,
      // The per-user Start menu, where the installer puts the shortcut with the toast identity.
      startMenuDir: join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      readShortcut: (path) => shell.readShortcutLink(path),
    },
    // The API is up before the window loads, so the renderer can connect at once; it shows no
    // sessions until the snapshot says ready.
    onApiReady: (server) => {
      apiToken = server.token();
      registerConnectionIpc(server);
      createMainWindow();
    },
  });
}

// app.exit does not stop this module from running, so a second instance never starts services.
if (primaryInstance) {
  app
    .whenReady()
    .then(async () => {
      // Early, before any window: Windows may start the app for a toast click and hand it over
      // at once (research EV-N3).
      Notification.handleActivation((details) => {
        activation.handle(details);
      });
      denyAllPermissions(session.defaultSession);
      protocol.handle(
        APP_SCHEME,
        createAppProtocolHandler(join(__dirname, '../renderer'), (path) => readFile(path), warn),
      );
      await startServices();
    })
    .catch(async (error: unknown) => {
      const failure = describeStartupFailure(error, () => (apiToken === null ? [] : [apiToken]));
      // Never the raw error: its text can hold the API token or a URL with credentials.
      console.error(`Startup failed while ${failure.words}: ${failure.detail}`);
      logFile?.log(`Startup failed while ${failure.words}: ${failure.detail}`);
      if (error instanceof Error && error.stack !== undefined) logFile?.log(error.stack);
      try {
        await showStartupFailure(failure, {
          showMessageBox: (options) => dialog.showMessageBox(options),
          openPath: (path) => shell.openPath(path),
          exit: (code) => {
            app.exit(code);
          },
          logFolder: paths.logsDir,
        });
      } catch {
        app.exit(1);
      }
    });
}

app.on('window-all-closed', () => {
  app.quit();
});

// Stop polling, end the app's attach PTYs (the sessions keep running under Claude Code's
// supervisor), close the API (which deletes api.json) and the store before the process ends.
let shutDown = false;
app.on('before-quit', (event) => {
  // Whoever asked to quit, the window closes without the sheet from here on.
  quitGate.allowClose();
  if (shutDown) return;
  event.preventDefault();
  shutDown = true;
  const current = running;
  running = null;
  (current?.close() ?? Promise.resolve())
    .catch((error: unknown) => {
      console.error('Failed to shut down cleanly:', error);
    })
    .finally(() => {
      app.quit();
    });
});
