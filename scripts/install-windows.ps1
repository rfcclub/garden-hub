# Install the Garden Hub desktop app for the current Windows user (#353).
#
# One step, no administrator rights, no terminal afterwards:
#   powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
#
# It copies the app and the node.exe that runs it to
# %LOCALAPPDATA%\GardenHub, adds a Start menu shortcut, starts the app in the
# background at sign-in so notifications arrive with the window closed, and
# registers the garden-hub:// link a clicked notification opens. Everything is
# written under the current user's own profile (HKCU); remove it again with
# scripts\uninstall-windows.ps1. The device token is never written here: the
# app keeps it in Windows' own secure storage (DPAPI) after you pair.
#
# The file list below is checked against the app's imports by
# tools/ghub-notify-windows.test.mjs.
param(
  [string]$Node = ''
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$target = Join-Path $env:LOCALAPPDATA 'GardenHub'
$appId = 'GardenHub.Desktop'

$tools = @(
  'ghub-desktop.mjs', 'ghub-client.mjs', 'ghub-client-rules.ts', 'ghub-hub-address.mjs',
  'ghub-secure-store.mjs', 'ghub-notify-poll.mjs', 'ghub-notify-rules.ts', 'ghub-notify-windows.mjs'
)
$pages = @('index.html', 'map.js', 'client.js', 'client.css')

# Node runs the app. Use the one named, or the one on the path, and keep a copy
# so the app does not depend on what is installed later.
if ($Node -eq '') {
  $found = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $found) { throw 'node.exe was not found. Install Node 22.18 or newer, or pass -Node <path to node.exe>.' }
  $Node = $found.Source
}
$version = [version]((& $Node --version).TrimStart('v'))
if ($version -lt [version]'22.18.0') { throw "Node $version is too old; 22.18 or newer is needed." }

$null = New-Item -ItemType Directory -Force -Path (Join-Path $target 'app\tools'), (Join-Path $target 'app\clients\shared')
Copy-Item -Force $Node (Join-Path $target 'node.exe')
foreach ($file in $tools) { Copy-Item -Force (Join-Path $repo "tools\$file") (Join-Path $target 'app\tools') }
foreach ($file in $pages) { Copy-Item -Force (Join-Path $repo "clients\shared\$file") (Join-Path $target 'app\clients\shared') }
Set-Content -Path (Join-Path $target 'app\package.json') -Value '{"type":"module"}' -Encoding ASCII

# A hidden launcher: a shortcut straight to node.exe would show a console window.
$launcher = Join-Path $target 'GardenHub.vbs'
@'
Set shell = CreateObject("WScript.Shell")
base = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
args = ""
For Each a In WScript.Arguments
  args = args & " """ & Replace(a, """", "") & """"
Next
shell.Run """" & base & "\node.exe"" """ & base & "\app\tools\ghub-desktop.mjs""" & args, 0, False
'@ | Set-Content -Path $launcher -Encoding ASCII

# Start menu entry, opening the window.
$shortcutPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Garden Hub.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$shortcut.Arguments = "`"$launcher`" --window"
$shortcut.WorkingDirectory = $target
$shortcut.Description = 'Garden Hub chat'
$shortcut.Save()

# Background start at sign-in: no window, only the notifier.
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
Set-ItemProperty -Path $run -Name 'GardenHub' -Value "wscript.exe `"$launcher`" --background"

# The name notifications are shown under.
$appKey = "HKCU:\Software\Classes\AppUserModelId\$appId"
$null = New-Item -Force -Path $appKey
Set-ItemProperty -Path $appKey -Name 'DisplayName' -Value 'Garden Hub'

# The link a clicked notification opens: garden-hub://open?thread=... or ?room=...
$proto = 'HKCU:\Software\Classes\garden-hub'
$null = New-Item -Force -Path "$proto\shell\open\command"
Set-ItemProperty -Path $proto -Name '(default)' -Value 'URL:Garden Hub'
Set-ItemProperty -Path $proto -Name 'URL Protocol' -Value ''
Set-ItemProperty -Path "$proto\shell\open\command" -Name '(default)' -Value "wscript.exe `"$launcher`" --window --open `"%1`""

# Start it now so notifications work before the next sign-in.
Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList "`"$launcher`" --background"
Write-Output 'Garden Hub is installed. Open it from the Start menu, pair it with the code the hub shows, and turn on notifications.'
