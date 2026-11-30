# Windows notifications (toasts) for M2 "Needs you"

Research date: 2026-11-29. Time box about 2 hours. Experiment: `spikes/windows-toasts/` with the repository's pinned Electron 45.5.0 on Windows 11 Pro (build 26300), Windows PowerShell 5.1 for the WinRT checks.

Verdicts: **observed** (seen in the experiment), **documented** (source below), **inferred** (follows from observations, not tested end to end), **unverified**.

## Summary and recommendation

Use Electron's built-in `Notification` API. No extra package is needed.

1. Set the identity in the main process before `app.whenReady()`: `app.setAppUserModelId('app.orchtopus.desktop')` (the `appId` from `electron-builder.yml`) and `app.setToastActivatorCLSID('<fixed GUID>')`. Electron 45 then creates the Start Menu shortcut and the COM activator registration itself (observed).
2. Build every toast with `toastXml`, so the toast carries our own `launch` string (for example `case=<case id>`). Electron's own toasts have no `launch` attribute, so a click on the body after a restart arrives with empty arguments and cannot name the case (observed).
3. Register `Notification.handleActivation()` once, early. It receives activations while the app runs, for toasts left from before a restart, and on a cold start (observed, but only through the COM activator). That it receives real clicks on the banner and in Notification Center is inferred (COM-simulated), see Q1.3. Every activation opens the card for that case. Nothing else.
4. Set `id` = case id (Windows Tag) and `groupId` = project (Windows Group). A newer toast with the same Tag replaces the old one; `close()` removes it from Notification Center (observed). After a restart, show-then-close with the same Tag removes a leftover toast (observed).
5. Treat activation arguments as untrusted input. Any process of the same user can call the activator with any string (the spike did exactly that). Parse strictly, look up the case, open the card.
6. Respect Windows Do Not Disturb. Orchtopus quiet hours run first and decide whether a toast is sent at all; Windows then decides whether a banner appears. The inbox always gets the case.
7. Default content is private: event type only, no project name, never command text.

One change to the build config follows from the experiment: `signAndEditExecutable: false` in `electron-builder.yml` skips the icon and version info of `Orchtopus.exe`. Electron names the Start Menu shortcut after the exe's version info, so the packaged app would likely get `Electron.lnk` and fight over it with dev runs and other unbranded Electron apps (inferred, see Q1.4). electron-builder 26.18 itself suggests `signExecutable: false` to skip only signing.

## Q1. Showing toasts and receiving clicks

### 1.1 What Electron needs (documented)

- The Electron tutorial says a Windows app needs "a Start Menu shortcut with an AppUserModelID and a corresponding ToastActivatorCLSID". With Squirrel this is automatic; "During development, you may have to call app.setAppUserModelId() yourself." Source: https://www.electronjs.org/docs/latest/tutorial/notifications (read 2026-11-29, undated page).
- Electron 45.5.0 typings (`electron.d.ts`) add `app.setToastActivatorCLSID(id)` and `app.toastActivatorCLSID`: "If this method is never called, a random CLSID is generated once per run." It should be called "before showing notifications so the value is baked into the registration/shortcut."
- `Notification.handleActivation(callback)` (Windows): invoked on click, reply or action "regardless of whether the original Notification object is still in memory", including cold start and toasts that persisted in Action Center after a restart. If an activation happened before registration, the callback runs at once. Source: https://www.electronjs.org/docs/latest/api/notification (read 2026-11-29) and the 45.5.0 typings.
- `ActivationArguments`: `type` (`click`, `action`, `reply`), `arguments` (raw string), `actionIndex`, `reply`, `userInputs`. Source: https://www.electronjs.org/docs/latest/api/structures/activation-arguments.
- No version history is shown on these pages, so the Electron version that introduced `handleActivation` is unverified. It is present in 45.5.0.

### 1.2 What Electron 45 does on start (observed)

With `setAppUserModelId` and `setToastActivatorCLSID` set and no installer:

- Electron created `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Electron.lnk` with `System.AppUserModel.ID` = our AUMID and `System.AppUserModel.ToastActivatorCLSID` = our CLSID, target = the running exe, no arguments.
- Electron created `HKCU\Software\Classes\CLSID\{clsid}` ("Electron Notification Activator", `CustomActivator` = 1) with `LocalServer32` = the exe path, no arguments.
- Windows created `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\<aumid>`.
- `Notification.isSupported()` was `true`; toasts reached Notification Center in dev (`electron.exe`) and in the packaged layout (renamed exe, app in `resources/app`).

This does not touch the rule "Orchtopus writes nothing into the user's project repositories": nothing goes into a project. But Electron does write outside the Orchtopus data folder, a shortcut and an HKCU class registration. Both need a cleanup path (uninstaller, and a "reset notification registration" action).

Because the shortcut name comes from the exe (Q1.4), a dev or spike run with an unbranded `electron.exe` overwrites an existing `Electron.lnk` and its CLSID's `LocalServer32`, even when they belong to another unbranded Electron app. Back them up first (`spikes/windows-toasts/README.md`, "Before a run").

### 1.3 Clicks, Action Center, restart, cold start

| Case | Result | Verdict |
|---|---|---|
| App running, activation of a toast built by Electron (no `toastXml`) | `handleActivation` with `type: 'click'`, `arguments: ''`. No instance `click` event | observed (COM) |
| App running, activation of the action button "Open" | `handleActivation` with `type: 'action'`, `arguments: 'type=action&action=0&tag=case-5'`, `actionIndex: 0`, and the instance `action` event | observed (COM) |
| App running, `toastXml` with `launch="orchtopus-case=case-4"` | `handleActivation` with `arguments: 'orchtopus-case=case-4'` | observed (COM) |
| App not running (packaged layout) | Windows COM started `ToastSpike.exe -Embedding`; `handleActivation` got `arguments: 'orchtopus-case=case-4'` about 150 ms after start | observed (COM) |
| Toasts after the app exited | Still listed in Notification Center with Tag and Group | observed |
| Dev mode, app not running | `LocalServer32` is `electron.exe` without the app path, so a cold start would open Electron's default app, not Orchtopus | inferred |
| Real mouse click on a banner or in Notification Center | Not tested. UI Automation did not find the Notification Center window, and Do Not Disturb was on, so no banner appeared | unverified |

"COM" means `spikes/windows-toasts/activate.ps1`: it creates the registered activator and calls `INotificationActivationCallback::Activate`, which is the path Windows uses for COM-activated desktop toasts. A real click also passes `-ToastActivated` on a cold start and may raise the instance `click` event; that difference is the open item above.

Electron's default toast XML, read back from Notification Center:

```xml
<toast>
 <header id="acme-app" title="acme-app" arguments=""/>
 <visual><binding template="ToastGeneric"><text>…</text><text>…</text></binding></visual>
 <actions><action activationType="foreground" arguments="type=action&amp;action=0&amp;tag=case-5" content="Open"/></actions>
</toast>
```

No `launch` attribute on `<toast>`: this is why the body click carries no case id. With `toastXml` we set `launch` ourselves.

### 1.4 Shortcut name and the packaged app (observed, then inferred)

- Dev run (`electron.exe`) and packaged layout (`ToastSpike.exe`, Electron's version info unchanged, `productName` "ToastSpike") both used the shortcut name `Electron.lnk`. The second app rewrote the first app's shortcut: new AUMID and target, the old CLSID kept, and that CLSID's `LocalServer32` moved to the second exe (observed).
- So the shortcut name comes from the exe's version info, not from `package.json` (inferred).
- `electron-builder.yml` has `signAndEditExecutable: false`. electron-builder 26.18.0 (`app-builder-lib/out/winPackager.js`) logs for this case: "executable resource editing and code signing skipped" and suggests `signExecutable: false` "to skip only code signing while keeping icon and metadata applied". Without that change the packaged Orchtopus likely gets `Electron.lnk` too (inferred; check with `npm run package` in M2).
- Use a separate AUMID and CLSID for dev runs (for example `app.orchtopus.desktop.dev`), so dev runs never take over the installed app's registration.

### 1.5 Several toasts, replacing, removing

| Action | Result | Verdict |
|---|---|---|
| Five toasts at once, groups `acme-app` and `upload-fix`, `groupTitle` set | All in Notification Center; `groupTitle` becomes a `<header>` per project | observed |
| New `Notification` with the same `id` and `groupId` | Replaces the old one (one entry, new text), also with `toastXml` | observed |
| `toastXml` without `id` | Tag = random UUID, Group = "Notifications" | observed |
| `toastXml` with `id` and `groupId` | Tag and Group are kept | observed |
| `close()` on a shown toast | Removed from Notification Center | observed, documented |
| After restart: `new Notification({id})` then `close()` without `show()` | Not removed | observed |
| After restart: `show()` with the same Tag, then `close()` 500 ms later | Removed. With Do Not Disturb off this may flash a banner (unverified) | observed |
| `ToastNotificationManager.History.Remove(tag, group, aumid)` from another process | Removed | observed |
| Malformed `toastXml` | `failed` event with an XML error, nothing shown | observed, documented |

Electron has `Notification.remove()`, `removeAll()`, `removeGroup()` and `getHistory()` only on macOS (documented). On Windows there is no way from Electron to list or clear old toasts after a restart. Recommendation: keep a small record of shown toasts (case id, project) in the data folder; on start, for every case that is already resolved, show-then-close with the same Tag. If the banner flash shows up in testing, use `History.Remove` through a small native helper instead.

## Q2. Action buttons

- Possible: `actions: [{ type: 'button', text: 'Open' }]` or an `<action>` in `toastXml` (observed). Windows also supports `selection` and `hasReply` (documented).
- A toast cannot approve anything by itself. Every button and every click only hands an argument string to Orchtopus (`handleActivation`). What happens is decided by our handler. The guarantee therefore lives in code:
  - The handler maps every activation type (`click`, `action`, `reply`) and every argument to one thing: open the card for the case.
  - Never use `hasReply`: a reply field would let the user answer Claude from the toast.
  - No `activationType="protocol"` and no `orchtopus://` protocol handler for this: a protocol link can be opened by any web page or app.
  - Arguments come from outside (any same-user process can call the activator, observed). Accept only `case=<id>` with an id that exists and is open; ignore everything else and log it.
- Recommendation: no button at all. The whole toast is the "Open" action; a button labelled "Open" adds nothing and invites "Allow" requests later. If a button is wanted, one "Open" button with the same argument as the body.
- Add a unit test that feeds every activation type and malformed arguments to the handler and checks that the only effect is "open card" or "ignore".

## Q3. Do Not Disturb, Focus Assist, app notifications off

### Observed on the test machine

| Source | Value |
|---|---|
| `SHQueryUserNotificationState` (documented API) | `5` = `QUNS_ACCEPTS_NOTIFICATIONS` |
| WNF state `WNF_SHEL_QUIETHOURS_ACTIVE_PROFILE_CHANGED` (undocumented) | `1` = priority only, that is Do Not Disturb on |
| `ToastNotifier.Setting` for the spike AUMID (documented WinRT) | `Enabled` |
| Toasts while Do Not Disturb was on | Delivered to Notification Center; Electron's `close` fired with `reason: 'timedOut'` about 80 ms after `show` |
| `scenario="urgent"` while Do Not Disturb was on | Same as above: no breakthrough for an app that the user has not allowed |

So the documented `SHQueryUserNotificationState` did not report Windows 11 Do Not Disturb. Only the undocumented WNF state did.

### Sources

- `SHQueryUserNotificationState`: "If this function returns QUNS_QUIET_TIME, notifications should be displayed only if critical." https://learn.microsoft.com/en-us/windows/win32/api/shellapi/nf-shellapi-shqueryusernotificationstate (page updated 2025-10-31). Values: https://learn.microsoft.com/en-us/windows/win32/api/shellapi/ne-shellapi-query_user_notification_state.
- Electron's tutorial points to `windows-notification-state` (a wrapper of the same function) to learn whether Windows "will silently throw the notification away".
- `windows-focus-assist` reads the WNF state and warns the API is undocumented and can break at any time (registry README, 1.4.0, 2024-10-01).
- Toast schema: `scenario="urgent"` can break through Do Not Disturb, and the user can change this in notification settings. https://learn.microsoft.com/en-us/uwp/schemas/tiles/toastschema/element-toast (updated 2023-10-18). The per-app registry value `AllowUrgentNotifications` exists on the test machine for one app (observed).
- Microsoft support, notifications and Do Not Disturb: https://support.microsoft.com/en-us/help/4014934.

### Recommendation

- Orchtopus never tries to get around Windows. Do Not Disturb and "notifications off for this app" are the user's choice in Windows.
- Order: event → Orchtopus rule (F29 matrix, quiet hours) → channel. Quiet hours suppress the toast; the case still lands in the inbox and on the card.
- Detect "app notifications off" through `ToastNotifier.Setting` (documented) and show a hint in Orchtopus settings: "Windows notifications are off for Orchtopus. Turn them on in Windows Settings > System > Notifications." Electron cannot read this; it needs a small native helper or a PowerShell call (about 600 ms per call here, so only on demand, never per toast).
- Do Not Disturb detection is optional and best effort (WNF, undocumented). If built, it only adds a hint: "Windows Do Not Disturb is on. Cases still arrive in the inbox." It never changes behaviour.
- `scenario="urgent"` for "dangerous command waiting" is an opt-in setting. Windows still asks the user to allow urgent notifications for the app.
- What other apps do (Slack, Teams and similar) was not researched with sources in this time box.

## Q4. Content on shared screens and the lock screen

Facts:

- Windows has a per-app setting "Hide content when notifications are on lock screen" (Microsoft support page above). Sources differ on the default (community sources, not verified here). Orchtopus cannot set it and should not.
- Toasts appear above every window, also while the screen is shared. `SHQueryUserNotificationState` reports presentation mode and full-screen apps (documented), not screen sharing.
- Electron's `powerMonitor` emits `lock-screen` and `unlock-screen` on Windows (Electron docs; not tested here).

Proposed rule: a toast says what kind of case it is, never what the case contains. Command text never appears in a toast at any setting: it can hold paths, hostnames or secrets, and a dangerous command shown on a shared screen invites a wrong decision from outside the app.

| Level | Title | Body | Default |
|---|---|---|---|
| Private | "Permission needed" | "A session needs you. Open Orchtopus." | yes |
| Project | "Permission needed" | "acme-app needs you." | |
| Detailed | "Permission needed: acme-app" | Session name and a short Orchtopus-written summary (for example "wants to run a shell command"), never the command | |

While the screen is locked, Orchtopus always uses Private, whatever the level (setting "Always private on the lock screen", default on).

## Q5. Alternatives

None is needed: Electron 45 covers XML toasts, Tag and Group, activation after restart and cold start. For reference:

| Package | Latest | Licence | Kind | Verdict for Orchtopus |
|---|---|---|---|---|
| Electron `Notification` (built in) | 45.5.0 | MIT | built in | Use |
| `node-notifier` | 12.1.0, 2026-10-31 | MIT; bundled SnoreToast LGPL-3 | spawns an external exe (SnoreToast); must be unpacked from asar | No: second process per toast, LGPL binary in the bundle, its own AUMID handling |
| `electron-windows-notifications` | 3.0.8, 2020-12-02 | MIT | NodeRT (WinRT bindings, NAN, built from source) | No: unmaintained since 2020, native build |
| `electron-windows-interactive-notifications` | 0.7.7, 2017-02-13 | MIT | native, needs msbuild and Visual Studio | No: replaced by `handleActivation` |
| `@nodert-win10-rs4/windows.ui.notifications` | 0.4.4, 2019-11-06 | Apache-2.0 | NodeRT, NAN, built from source | No for toasts. Would give `History.Remove` and `ToastNotifier.Setting`, but a 2019 NAN addon is a maintenance risk |
| `windows-notification-state` | 2.0.0, 2022-07-08 | MIT | N-API addon, built from source | No: misses Windows 11 Do Not Disturb (observed) |
| `windows-focus-assist` | 1.4.0, 2024-10-01 | MIT | N-API addon, built from source, undocumented WNF | Only if the optional Do Not Disturb hint is wanted; repository link in the registry returned 404 |

Sources: npm registry JSON (`https://registry.npmjs.org/<name>`), read 2026-11-29; GitHub pages of `mikaelbr/node-notifier`, `felixrieseberg/windows-notification-state`, `felixrieseberg/electron-windows-notifications`, `felixrieseberg/electron-windows-interactive-notifications`, `NodeRT/NodeRT`. npmjs.com pages returned 403 to the fetcher.

For the two small needs Electron lacks (`History.Remove`, `ToastNotifier.Setting`), a few lines of C++ in our own N-API addon, built like `node-pty` and `better-sqlite3`, are a better fit than an old package. Decide in M2 whether they are needed at all.

## Setup steps

### Dev (`npm run dev`)

1. In `src/main`, before `app.whenReady()`: `app.setAppUserModelId(app.isPackaged ? 'app.orchtopus.desktop' : 'app.orchtopus.desktop.dev')` and `app.setToastActivatorCLSID(app.isPackaged ? PROD_CLSID : DEV_CLSID)` (two fixed GUIDs in code).
2. Register `Notification.handleActivation()` before the window exists; queue the case id until the renderer is ready.
3. Nothing to install. Electron creates `Electron.lnk` and the CLSID key on first start.
4. Clicks work while the dev app runs. A click after the dev app exited starts bare `electron.exe` (inferred); acceptable in dev.

### Packaged (`npm run package`, electron-builder 26, directory build)

1. Change `signAndEditExecutable: false` to `signExecutable: false` in `electron-builder.yml`, so `Orchtopus.exe` gets its name and icon (verify the shortcut becomes `Orchtopus.lnk`).
2. Same code as dev; `app.isPackaged` picks the production AUMID and CLSID.
3. `app.requestSingleInstanceLock()`: a cold start from a toast must hand the case to a running instance (Windows normally reaches the running instance through COM, but a click during start-up could start a second process; unverified).
4. The installer (later milestone) removes the shortcut and `HKCU\Software\Classes\CLSID\{PROD_CLSID}` on uninstall.

## Settings to offer

| Setting | Proposed default |
|---|---|
| Windows notifications (channel on or off) | On |
| Events that notify (F29 matrix, toast column): permission, dangerous command waiting, question from Claude, stalled session | All four on; other events off |
| Content level: Private, Project, Detailed | Private |
| Always private on the lock screen | On |
| Quiet hours (Orchtopus schedule) | Off |
| During quiet hours, still notify for dangerous command waiting | Off |
| Mark dangerous command waiting as urgent (can break through Windows Do Not Disturb if allowed in Windows) | Off |
| Keep the toast on screen until dismissed (`timeoutType: 'never'`) for dangerous command waiting | Off |
| Sound | On (Windows default sound) |

Not settings: a toast is removed when its case is resolved in the app; a toast only ever opens the card.

## Open questions for the user

1. Content default: is Private (no project name) right for you, or should the default be Project?
2. Should dangerous command waits be allowed to break through Windows Do Not Disturb at all (opt-in setting), or never?
3. A button "Open" on the toast, or no button (click on the toast opens the card)?
4. Is it acceptable that Electron writes a Start Menu shortcut and an HKCU registry key for notifications (outside the Orchtopus data folder)? Without them Windows does not deliver clicks.

## Not verified, to do in M2

- A real mouse click on a banner and in Notification Center (running app, after restart, cold start with `-ToastActivated`), with Do Not Disturb off. Five minutes by hand with the spike.
- Whether a real click also raises the instance `click` event.
- The shortcut name of the packaged app after the `signExecutable` change.
- Whether show-then-close after a restart flashes a banner when Do Not Disturb is off.
- `powerMonitor` lock events on Windows.

## Gotchas from the spike

- npm 11.19 installed `electron` 45.5.0 without the binary (`node_modules/electron/dist` missing); `node node_modules/electron/install.js` fixed it.
- Spike runs leave `Electron.lnk`, a CLSID key and a notification settings key behind, and overwrite an existing `Electron.lnk` of another app. `spikes/windows-toasts/README.md` has backup, cleanup and restore commands. On the test machine no `Electron.lnk` existed before the runs, the CLSID keys were new GUIDs and no other app's registration was touched; everything the spike wrote was removed after this research.
- Windows PowerShell 5.1 is needed for the WinRT calls; PowerShell 7 has no WinRT projection.

## Evidence entries to add

Added to `docs/evidence/claude-code-setup.md` as EV-N1 to EV-N7.

Proposed for a notifications section in an evidence register (the lead decides where):

| Id | Decision | Source | Level | Checked |
|---|---|---|---|---|
| EV-N1 | **Use Electron's built-in `Notification` with `toastXml`, `id` = case id, `groupId` = project.** Electron 45.5.0 supports XML toasts, Tag and Group, `close()` removes from Notification Center | electronjs.org/docs/latest/api/notification; spike `spikes/windows-toasts/` | D, M-O | 2026-11-29 |
| EV-N2 | **Set `app.setAppUserModelId` and a fixed `app.setToastActivatorCLSID` before ready; separate values for dev.** Electron then writes the Start Menu shortcut and the HKCU COM registration itself; without a fixed CLSID one is generated per run | Electron 45.5.0 `electron.d.ts`; tutorial/notifications; spike | D, M-O | 2026-11-29 |
| EV-N3 | **All toast clicks go through `Notification.handleActivation`, with our own `launch` argument.** Works while running, after restart and on cold start (COM-simulated); Electron's default toast has no `launch`, so body clicks carry no id | api/notification; spike | D, M-O | 2026-11-29 |
| EV-N4 | **Activation arguments are untrusted; every activation only opens a card.** Any same-user process can call the activator with any string | spike `activate.ps1` | M-O | 2026-11-29 |
| EV-N5 | **`SHQueryUserNotificationState` does not report Windows 11 Do Not Disturb; respect Windows, do not detect by default.** The only working source is undocumented WNF | learn.microsoft.com SHQueryUserNotificationState; spike `state.ps1`, `focus.ps1` | D, M-O | 2026-11-29 |
| EV-N6 | **Private toast content by default, never command text, always private on the lock screen** | Team rule, reason in this document (Q4) | O | 2026-11-29 |
| EV-N7 | **`signExecutable: false` instead of `signAndEditExecutable: false`,** so the exe keeps name and icon and the notification shortcut is not `Electron.lnk` | electron-builder 26.18.0 `winPackager.js` log text; spike shortcut naming | V, M-O | 2026-11-29 |
