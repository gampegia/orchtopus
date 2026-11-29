# Read-only: prints what SHQueryUserNotificationState reports right now.
# Run: powershell -NoProfile -File state.ps1
Add-Type -Namespace Spike -Name Shell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll")]
public static extern int SHQueryUserNotificationState(out int state);
'@
$names = @{ 1 = 'QUNS_NOT_PRESENT'; 2 = 'QUNS_BUSY'; 3 = 'QUNS_RUNNING_D3D_FULL_SCREEN'; 4 = 'QUNS_PRESENTATION_MODE'; 5 = 'QUNS_ACCEPTS_NOTIFICATIONS'; 6 = 'QUNS_QUIET_TIME'; 7 = 'QUNS_APP' }
$state = 0
$hr = [Spike.Shell]::SHQueryUserNotificationState([ref]$state)
[pscustomobject]@{ hr = $hr; state = $state; name = $names[$state] } | ConvertTo-Json -Compress
