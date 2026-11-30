# Warm parser: one command per stdin line (JSON string), prints command names per line.
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $cmd = $line | ConvertFrom-Json
  $t = $null; $e = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($cmd, [ref]$t, [ref]$e)
  $names = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $_.GetCommandName() }
  [Console]::Out.WriteLine((@{ names = @($names); errors = $e.Count } | ConvertTo-Json -Compress))
}
