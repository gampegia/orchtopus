// Throwaway spike: Windows toasts from Electron 45.5.0.
// Findings: docs/research/2026-11-29-windows-notifications.md
//
// Usage (from this folder):
//   npx electron . --aumid <id> [--clsid <guid>|random] [--scene <name>] [--exit-after <ms>]
// Scenes: basic (default), listen (only register handleActivation and wait).
// Every event is appended as one JSON line to logs/toasts.log.

const { app, Notification } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// A packaged copy (see README) has no command-line flags when Windows or COM starts
// it, so it reads its fixed values from config.json next to this file.
let config = {};
try {
  config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
} catch {
  // No config: dev run with flags.
}
// Windows starts the activator with -ToastActivated (shell) or -Embedding (COM).
const coldStart = process.argv.some((a) => /^[-/](ToastActivated|Embedding)$/i.test(a));
const aumid = arg('aumid', config.aumid || '');
const clsid = arg('clsid', config.clsid || 'random');
const scene = coldStart ? 'listen' : arg('scene', 'basic');
const exitAfter = Number(arg('exit-after', '20000'));
const logFile = path.join(__dirname, 'logs', 'toasts.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });

function log(event, data = {}) {
  const line = JSON.stringify({
    t: new Date().toISOString(),
    pid: process.pid,
    scene,
    event,
    ...data,
  });
  fs.appendFileSync(logFile, line + '\n');
  console.log(line);
}

log('argv', { argv: process.argv.slice(1) });

// Must run before notifications are shown.
if (aumid) app.setAppUserModelId(aumid);
if (clsid !== 'random') app.setToastActivatorCLSID(clsid);

function watch(n, label) {
  n.on('show', () => log('show', { label, id: n.id }));
  n.on('click', () => log('click', { label, id: n.id }));
  n.on('close', (e) => log('close', { label, id: n.id, reason: e && e.reason }));
  n.on('action', (e) => log('action', { label, id: n.id, actionIndex: e && e.actionIndex }));
  n.on('failed', (e, error) => log('failed', { label, id: n.id, error: String(error) }));
  return n;
}

const keep = []; // Hold references so objects are not garbage collected during the run.

function show(label, options) {
  const n = watch(new Notification(options), label);
  keep.push(n);
  n.show();
  return n;
}

const escapeXml = (s) =>
  s.replace(
    /[<>&'"]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c],
  );

app.whenReady().then(() => {
  log('ready', {
    supported: Notification.isSupported(),
    toastActivatorCLSID: app.toastActivatorCLSID,
    execPath: path.basename(process.execPath),
  });

  Notification.handleActivation((details) => log('handleActivation', { details }));

  if (scene === 'basic') {
    const c1 = show('case-1', {
      id: 'case-1',
      groupId: 'acme-app',
      groupTitle: 'acme-app',
      title: 'Permission needed',
      body: 'acme-app wants to run a command. Open Orchtopus to decide.',
    });
    show('case-2', {
      id: 'case-2',
      groupId: 'acme-app',
      groupTitle: 'acme-app',
      title: 'Question from Claude',
      body: 'acme-app has a question for you.',
    });
    show('case-3', {
      id: 'case-3',
      groupId: 'upload-fix',
      groupTitle: 'upload-fix',
      title: 'Session stalled',
      body: 'upload-fix has not moved for 10 minutes.',
    });
    show('case-5-actions', {
      id: 'case-5',
      groupId: 'acme-app',
      title: 'Dangerous command waiting',
      body: 'Open Orchtopus and hold the button to allow.',
      actions: [{ type: 'button', text: 'Open' }],
    });
    const launch = escapeXml('orchtopus-case=case-4');
    show('case-4-xml', {
      toastXml: `<toast launch="${launch}" activationType="foreground">
  <visual><binding template="ToastGeneric">
    <text>Permission needed</text>
    <text>A session wants to run a command. Open Orchtopus to decide.</text>
  </binding></visual>
  <actions>
    <action content="Open" arguments="${escapeXml('orchtopus-open=case-4')}" activationType="foreground"/>
  </actions>
</toast>`,
    });
    show('bad-xml', { toastXml: '<toast><visual>' });

    // Replace: a new object with the same id (Tag) and group as case-1.
    setTimeout(() => {
      show('case-1-update', {
        id: 'case-1',
        groupId: 'acme-app',
        groupTitle: 'acme-app',
        title: 'Permission needed (updated)',
        body: 'acme-app still waits for a decision.',
      });
      log('replaced', { id: c1.id });
    }, 4000);

    // Resolve: the case was answered in the app, so remove its toast.
    setTimeout(() => {
      const c2 = keep.find((n) => n.id === 'case-2');
      c2.close();
      log('closed-by-app', { id: 'case-2' });
    }, 7000);
  }

  if (scene === 'xml') {
    // Does toastXml keep id (Tag) and groupId (Group), so replace and close still work?
    const xml = (
      n,
    ) => `<toast launch="${escapeXml(`orchtopus-case=case-${n}`)}" activationType="foreground">
  <visual><binding template="ToastGeneric">
    <text>Permission needed</text><text>acme-app, version ${n}</text>
  </binding></visual>
  <actions><action content="Open" arguments="${escapeXml(`orchtopus-open=case-${n}`)}" activationType="foreground"/></actions>
</toast>`;
    show('xml-7', { id: 'case-7', groupId: 'acme-app', toastXml: xml(7) });
    show('xml-8', { id: 'case-8', groupId: 'acme-app', toastXml: xml(8) });
    // scenario="urgent" may break through Do Not Disturb (Windows 11 priority notifications).
    show('xml-9-urgent', {
      id: 'case-9',
      groupId: 'acme-app',
      toastXml: xml(9).replace('<toast ', '<toast scenario="urgent" '),
    });
    setTimeout(
      () => show('xml-7-update', { id: 'case-7', groupId: 'acme-app', toastXml: xml(77) }),
      3000,
    );
    setTimeout(() => {
      keep.find((n) => n.id === 'case-8').close();
      log('closed-by-app', { id: 'case-8' });
    }, 5000);
  }

  if (scene === 'seed') {
    // Leaves two toasts in Action Center for the next run (restart case).
    show('seed-1', { id: 'case-11', groupId: 'acme-app', title: 'Seed', body: 'acme-app case 11' });
    show('seed-2', { id: 'case-12', groupId: 'acme-app', title: 'Seed', body: 'acme-app case 12' });
  }

  if (scene === 'remove-after-restart') {
    // After a restart there is no object for the old toast. Try two ways to remove it by Tag.
    const a = new Notification({
      id: 'case-11',
      groupId: 'acme-app',
      title: 'Seed',
      body: 'acme-app case 11',
    });
    a.close(); // close() on an object that was never shown
    log('close-without-show', { id: 'case-11' });
    const b = watch(
      new Notification({ id: 'case-12', groupId: 'acme-app', title: 'Seed', body: 'resolved' }),
      'b',
    );
    keep.push(a, b);
    b.show(); // replaces the old toast with the same Tag and Group ...
    setTimeout(() => {
      b.close(); // ... then removes it
      log('show-then-close', { id: 'case-12' });
    }, 500);
  }

  setTimeout(() => {
    log('exit');
    app.quit();
  }, exitAfter);
});

// No windows: keep running until exit-after.
app.on('window-all-closed', () => {});
