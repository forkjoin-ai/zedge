# Registers (or removes) the Zedge companion in the current user's Startup
# folder. No administrator rights are needed: the generated VBScript launches
# the repository's tsx entry through the real Node.exe, hidden, at logon.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\zedge-windows-autostart.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\zedge-windows-autostart.ps1 -Remove
param([switch]$Remove)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$startupDir = [Environment]::GetFolderPath('Startup')
$vbsPath = Join-Path $startupDir 'Zedge Companion.vbs'

if ($Remove) {
  if (Test-Path -LiteralPath $vbsPath) {
    Remove-Item -LiteralPath $vbsPath -Force
    Write-Host "Removed Zedge companion autostart: $vbsPath"
  }
  else {
    Write-Host "No Zedge companion autostart entry at $vbsPath"
  }
  exit 0
}

function Find-NodeExe {
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  $pathValue = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  foreach ($dir in ($pathValue -split ';')) {
    if ([string]::IsNullOrWhiteSpace($dir)) { continue }
    $candidate = Join-Path $dir 'node.exe'
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  foreach ($candidate in @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  $winget = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path -LiteralPath $winget) {
    foreach ($package in (Get-ChildItem -LiteralPath $winget -Directory -Filter 'OpenJS.NodeJS*' -ErrorAction SilentlyContinue)) {
      $found = Get-ChildItem -LiteralPath $package.FullName -Recurse -Depth 3 -Filter 'node.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($found) { return $found.FullName }
    }
  }
  throw 'Could not find node.exe. Install Node.js or add it to PATH first.'
}

$node = Find-NodeExe
$tsxCli = Join-Path $repoRoot 'node_modules\tsx\dist\cli.mjs'
$tsconfig = Join-Path $repoRoot 'open-source\zedge\companion\tsconfig.json'
$entry = Join-Path $repoRoot 'open-source\zedge\companion\src\index.ts'
foreach ($required in @($tsxCli, $tsconfig, $entry)) {
  if (-not (Test-Path -LiteralPath $required)) {
    throw "Cannot register Zedge autostart; missing $required"
  }
}

function ConvertTo-VbsLiteral([string]$value) {
  return '"' + ($value -replace '"', '""') + '"'
}

$commandLine = @(
  (ConvertTo-VbsLiteral $node),
  (ConvertTo-VbsLiteral $tsxCli),
  '--tsconfig',
  (ConvertTo-VbsLiteral $tsconfig),
  (ConvertTo-VbsLiteral $entry)
) -join ' '

$vbsLines = @(
  'Set shell = CreateObject("WScript.Shell")',
  ('shell.CurrentDirectory = ' + (ConvertTo-VbsLiteral $repoRoot)),
  ('shell.Environment("PROCESS")("AEON_ROOT") = ' + (ConvertTo-VbsLiteral $repoRoot))
)
# Bake the companion backend overrides into the logon entry as well, so it
# behaves the same when launched outside the terminal that configured them.
foreach ($envName in @('ZEDGE_MOONSHINE_URL', 'ZEDGE_FAT_STATION_URL', 'ZEDGE_MOONSHINE_TIMEOUT_MS', 'ZEDGE_SLOW_MOONSHINE_TIMEOUT_MS', 'ZEDGE_API_KEY')) {
  $envValue = [Environment]::GetEnvironmentVariable($envName, 'User')
  if (-not [string]::IsNullOrWhiteSpace($envValue)) {
    $vbsLines += ('shell.Environment("PROCESS")(' + (ConvertTo-VbsLiteral $envName) + ') = ' + (ConvertTo-VbsLiteral $envValue))
  }
}
$vbsLines += ('shell.Run ' + (ConvertTo-VbsLiteral $commandLine) + ', 0, False')
$vbs = $vbsLines -join "`r`n"

Set-Content -LiteralPath $vbsPath -Value ($vbs + "`r`n") -Encoding ASCII
Write-Host "Registered Zedge companion autostart: $vbsPath"
Write-Host "Node: $node"
Write-Host "Repo: $repoRoot"

# Start it now through the same path the logon entry uses.
Start-Process -FilePath 'wscript.exe' -ArgumentList @((ConvertTo-VbsLiteral $vbsPath)) | Out-Null
Write-Host 'Started Zedge companion via wscript.'
