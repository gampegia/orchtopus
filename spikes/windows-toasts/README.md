# Spike: Windows toasts from Electron 45.5.0

Throwaway scripts for the M2 notification research. Findings: `docs/research/2026-11-29-windows-notifications.md`. Not part of the app build.

## Setup

```powershell
npm install
node node_modules/electron/install.js   # npm 11 left node_modules/electron/dist empty in this spike
```

`node_modules/`, `logs/` and `packaged/` are not committed.

## Scripts

| Script | Purpose |
|---|---|
| `main.js` | Electron main process without a window. `--aumid <id> --clsid <guid> --scene <basic\|xml\|seed\|remove-after-restart\|listen> --exit-after <ms>`. Logs every event to `logs/toasts.log`. Started with `-Embedding` or `-ToastActivated` it only listens |
| `history.ps1 -Aumid <id> [-Xml]` | Lists the toasts Action Center holds for an AUMID (Tag, Group, text, optional XML). Windows PowerShell 5.1 |
| `activate.ps1 -Clsid <guid> -Aumid <id> -Arguments <s>` | Calls the app's registered toast activator over COM, like Windows does on a click. Not a real click |
| `state.ps1` | `SHQueryUserNotificationState` |
| `focus.ps1` | Undocumented WNF state for Focus Assist / Do Not Disturb (read only) |
| `uia-click.ps1 -Match <text>` | Attempt at a real click through Notification Center with UI Automation. Did not find the Notification Center window in this run |

## Packaged layout

A copy of `node_modules/electron/dist` in `packaged/ToastSpike/` with `ToastSpike.exe` and the app in `resources/app/` (with a `config.json` holding `aumid` and `clsid`) behaves like an electron-builder directory build without resource editing.

## Cleanup after a run

Electron writes outside this folder when it starts with an AUMID:

- `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Electron.lnk` (AUMID and ToastActivatorCLSID on the shortcut)
- `HKCU\Software\Classes\CLSID\{clsid}` with `LocalServer32` = the exe path
- Windows adds `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\<aumid>`

Delete these and clear the history (`ToastNotificationManager.History.Clear(<aumid>)`) when done. Check that the shortcut's AUMID is the spike's before deleting it.
