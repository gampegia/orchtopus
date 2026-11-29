# Read-only: lists the toasts Action Center holds for one AUMID (Tag, Group, text).
# Needs Windows PowerShell 5.1 for the WinRT projection:
#   powershell -NoProfile -File history.ps1 -Aumid <id>
param([Parameter(Mandatory)] [string] $Aumid, [switch] $Xml)
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$items = [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($Aumid)
$out = foreach ($n in $items) {
  [pscustomobject]@{
    tag   = $n.Tag
    group = $n.Group
    text  = ($n.Content.GetElementsByTagName('text') | ForEach-Object { $_.InnerText }) -join ' | '
    xml   = if ($Xml) { $n.Content.GetXml() } else { $null }
  }
}
"count=$(@($items).Count)"
$out | ConvertTo-Json -Compress
