# Read-only: reads the undocumented WNF state that Windows uses for Focus Assist /
# Do Not Disturb (WNF_SHEL_QUIETHOURS_ACTIVE_PROFILE_CHANGED), the same source the
# npm package windows-focus-assist reads. 0 = off, 1 = priority only, 2 = alarms only.
#   powershell -NoProfile -File focus.ps1
Add-Type -Namespace Spike -Name Wnf -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("ntdll.dll")]
public static extern int NtQueryWnfStateData(ref ulong stateName, System.IntPtr typeId, System.IntPtr explicitScope,
  out uint changeStamp, byte[] buffer, ref uint bufferSize);
'@
$name = [uint64]'0x0D83063EA3BF1C75'
$buf = New-Object byte[] 4
$size = [uint32]4
$stamp = [uint32]0
$status = [Spike.Wnf]::NtQueryWnfStateData([ref]$name, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$stamp, $buf, [ref]$size)
$value = [BitConverter]::ToInt32($buf, 0)
$label = @{ 0 = 'off'; 1 = 'priority-only'; 2 = 'alarms-only' }[$value]
[pscustomobject]@{ ntstatus = ('0x{0:X8}' -f $status); size = $size; value = $value; label = $label } | ConvertTo-Json -Compress
