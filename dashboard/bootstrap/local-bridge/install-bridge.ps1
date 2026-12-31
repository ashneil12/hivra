# Hivra: set this Windows computer up for the local bridge. It lets an agent
# ask to run one command here, and nothing runs until you approve it in Hivra.
# The bridge only dials out to Hivra; nothing on your router or firewall changes.
# Run it as your own user account, not as Administrator. Source:
# https://github.com/hivra-cloud/hivra/tree/canary/services/host-connector
param(
  [Parameter(Position = 0)]
  [string]$Code = ""
)
$ErrorActionPreference = "Stop"
$Origin = '@@ORIGIN@@'

if ($Code -notmatch '^hvb_[A-Za-z0-9_-]{32}$') {
  [Console]::Error.WriteLine("Use the full command from Hivra, including the code at the end.")
  exit 1
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  [Console]::Error.WriteLine("Do not run this as Administrator. It sets the bridge up for your own account.")
  exit 1
}

function Find-Python3 {
  foreach ($cand in @("python", "python3", "py")) {
    $cmd = Get-Command $cand -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    $src = $cmd.Source
    if ($src -and $src.ToLowerInvariant().Contains("windowsapps")) { continue }
    try {
      $pyCheck = 'import sys; print(sys.executable); sys.exit(0 if sys.version_info >= (3, 8) else 1)'
      $argsList = if ($cand -eq "py") { @("-3", "-c", $pyCheck) } else { @("-c", $pyCheck) }
      $out = & $src @argsList 2>$null
      if ($LASTEXITCODE -eq 0 -and $out) {
        return ($out | Select-Object -Last 1).Trim()
      }
    } catch {}
  }
  return $null
}

$Python = Find-Python3
if (-not $Python) {
  [Console]::Error.WriteLine("The bridge needs Python 3.8 or newer, and Python 3 was not found.")
  [Console]::Error.WriteLine("Install it from https://www.python.org/downloads/windows/ (check 'Add python.exe to PATH') and run this command again.")
  exit 1
}
$PythonW = Join-Path (Split-Path -Parent $Python) "pythonw.exe"
$LaunchPython = if (Test-Path $PythonW) { $PythonW } else { $Python }

$ProgramDir = Join-Path $env:USERPROFILE ".hivra-bridge"
$ConfigDir = Join-Path $env:USERPROFILE ".config\hivra-bridge"
$ConfigPath = Join-Path $ConfigDir "config.json"
$SharedDir = Join-Path $env:USERPROFILE "Hivra"
New-Item -ItemType Directory -Force -Path $ProgramDir, $ConfigDir, $SharedDir | Out-Null

$Sid = $identity.User.Value
& icacls $ConfigDir /inheritance:r /grant:r "*${Sid}:(OI)(CI)(F)" | Out-Null
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("Could not restrict permissions on $ConfigDir.")
  exit 1
}

# @@FILES@@

$TempEnrol = Join-Path $ConfigDir ("enrol-" + [Guid]::NewGuid().ToString("N") + ".json")
try {
  $body = @{ token = $Code } | ConvertTo-Json -Compress
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$Origin/api/hivra/bridge/enrol" -ContentType "application/json" -Body $body -TimeoutSec 30
  } catch {
    [Console]::Error.WriteLine("Hivra did not accept that code. It may have expired or been used. Get a new command in Hivra.")
    exit 1
  }
  [IO.File]::WriteAllText($TempEnrol, $resp.Content, [Text.UTF8Encoding]::new($false))

  $pyWrite = @'
import json, os, sys
source, target, shared = sys.argv[1:4]
with open(source, "r", encoding="utf-8") as handle:
    settings = json.load(handle)
if not isinstance(settings, dict) or "bridgeKey" not in settings:
    sys.exit("Hivra's reply was not what the bridge expects.")
folders = [shared]
try:
    with open(target, "r", encoding="utf-8") as handle:
        kept = json.load(handle).get("allowedFolders")
    if isinstance(kept, list) and kept:
        folders = kept
except (OSError, ValueError, AttributeError):
    pass
settings["allowedFolders"] = folders
partial = target + ".new"
with open(partial, "w", encoding="utf-8") as handle:
    json.dump(settings, handle, indent=2)
os.replace(partial, target)
'@
  $pyWrite | & $Python -I - $TempEnrol $ConfigPath $SharedDir
  if ($LASTEXITCODE -ne 0) { exit 1 }
} finally {
  if (Test-Path $TempEnrol) { Remove-Item -Force -ErrorAction SilentlyContinue $TempEnrol }
}

& icacls $ConfigPath /inheritance:r /grant:r "*${Sid}:(F)" | Out-Null
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("Could not restrict permissions on $ConfigPath.")
  exit 1
}

$BridgeScript = Join-Path $ProgramDir "hivra_bridge.py"
$RunKeyPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$RunValueName = "HivraBridge"
$argStr = "`"$BridgeScript`" run --config `"$ConfigPath`""
$runCmd = "`"$LaunchPython`" $argStr"

try {
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($BridgeScript) } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
} catch {}

$Persistent = $false
try {
  if (-not (Test-Path $RunKeyPath)) { New-Item -Path $RunKeyPath -Force | Out-Null }
  Set-ItemProperty -Path $RunKeyPath -Name $RunValueName -Value $runCmd
  $Persistent = $true
} catch {}

$Started = $false
try {
  Start-Process -FilePath $LaunchPython -ArgumentList $argStr -WindowStyle Hidden
  $Started = $true
} catch {}

Write-Output ""
if ($Started -and $Persistent) {
  Write-Output "Done. The bridge is running and will start again when you log in."
} elseif ($Started) {
  Write-Output "Done. The bridge is running for this session (could not register automatic logon startup)."
} else {
  Write-Output "The bridge is installed. To run it now:"
  Write-Output "  `"$Python`" `"$BridgeScript`" run --config `"$ConfigPath`""
}
Write-Output ""
Write-Output "Shared folder: $SharedDir"
Write-Output "Commands you approve in Hivra start there. To allow more folders, edit `"allowedFolders`" in"
Write-Output "  $ConfigPath"
Write-Output "(your whole home folder is not allowed), then restart the bridge."
Write-Output ""
Write-Output "To disable auto-start: Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name $RunValueName"
Write-Output "Visual desktop viewing & control work out of the box on Windows (elevated Admin/UAC prompts still require manual approval)."
Write-Output "Pressing Revoke in Hivra also turns it off. Nothing runs here until you approve it in Hivra."
