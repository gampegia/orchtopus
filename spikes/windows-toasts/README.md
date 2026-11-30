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

## What a run writes outside this folder

Electron writes these when it starts with an AUMID:

- `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Electron.lnk` (AUMID and ToastActivatorCLSID on the shortcut). The name comes from the exe's version info, so a run **overwrites** an existing `Electron.lnk` of another unbranded Electron app.
- `HKCU\Software\Classes\CLSID\{clsid}` with `LocalServer32` = the exe path. If an existing `Electron.lnk` already has a CLSID, Electron reuses that CLSID and rewrites its `LocalServer32`.
- Windows adds `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\<aumid>`.

## Before a run: back up

PowerShell 7, from this folder:

```powershell
$lnk = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Electron.lnk"
New-Item -ItemType Directory -Force backup | Out-Null
if (Test-Path $lnk) {
  Copy-Item $lnk backup\Electron.lnk
  $old = (New-Object -ComObject Shell.Application).NameSpace((Split-Path $lnk)).ParseName('Electron.lnk').ExtendedProperty('System.AppUserModel.ToastActivatorCLSID')
  if ($old) { Set-Content backup\clsid.txt $old; reg export "HKCU\Software\Classes\CLSID\$old" backup\clsid.reg /y }
}
```

`backup/` is not committed.

## After a run: clean up

Replace `<aumid>` and `<clsid>` with the values of the run (the spike's `--aumid` and `--clsid`, or `config.json` for the packaged layout).

```powershell
$lnk = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Electron.lnk"
if (Test-Path $lnk) {
  $id = (New-Object -ComObject Shell.Application).NameSpace((Split-Path $lnk)).ParseName('Electron.lnk').ExtendedProperty('System.AppUserModel.ID')
  if ($id -like 'app.orchtopus.spike.*') { Remove-Item $lnk }
}
$k = 'HKCU:\Software\Classes\CLSID\<clsid>'
if ((Test-Path $k) -and ((Get-Item $k).GetValue('') -eq 'Electron Notification Activator')) { Remove-Item $k -Recurse }
Remove-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\<aumid>' -Recurse -ErrorAction SilentlyContinue
powershell -NoProfile -Command "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; [Windows.UI.Notifications.ToastNotificationManager]::History.Clear('<aumid>')"
```

## After a run: restore

Only if the backup step found an existing shortcut:

```powershell
if (Test-Path backup\Electron.lnk) { Copy-Item backup\Electron.lnk "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Electron.lnk" -Force }
if (Test-Path backup\clsid.reg) { reg import backup\clsid.reg }
```

If the backed-up CLSID was the one the spike reused, run the restore after the cleanup, so the other app's `LocalServer32` comes back.
