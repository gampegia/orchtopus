# Real shell click without a mouse: opens Notification Center (Win+N), finds a
# toast whose accessible name contains -Match, invokes it with UI Automation,
# then closes Notification Center. Windows PowerShell 5.1:
#   powershell -NoProfile -File uia-click.ps1 -Match 'upload-fix'
param([Parameter(Mandatory)] [string] $Match)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Spike -Name Keys -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);
'@
function Send-Chord([byte[]] $vks) {
  foreach ($vk in $vks) { [Spike.Keys]::keybd_event($vk, 0, 0, [UIntPtr]::Zero) }
  [array]::Reverse($vks)
  foreach ($vk in $vks) { [Spike.Keys]::keybd_event($vk, 0, 2, [UIntPtr]::Zero) }
}
Send-Chord @(0x5B, 0x4E) # Win+N
Start-Sleep -Milliseconds 1500
$root = [Windows.Automation.AutomationElement]::RootElement
$all = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
$hit = $null
foreach ($e in $all) {
  $name = $e.Current.Name
  if ($name -and $name -like "*$Match*" -and $e.Current.ControlType.ProgrammaticName -match 'ListItem|Button|Group') { $hit = $e; break }
}
if ($hit) {
  "found: [$($hit.Current.ControlType.ProgrammaticName)] $($hit.Current.Name)"
  $pattern = $null
  if ($hit.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); 'invoked' }
  elseif ($hit.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select(); 'selected (no invoke pattern)' }
  else { 'no invoke pattern' }
} else { 'not found' }
Start-Sleep -Milliseconds 800
Send-Chord @(0x1B) # Escape closes Notification Center if it is still open
