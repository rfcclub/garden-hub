# Remove the Garden Hub desktop app installed by install-windows.ps1 (#353).
# The paired device keeps no file here: unpair in the app, or remove the device
# on the hub, to revoke it. The notification setting and cursor are deleted too.
$ErrorActionPreference = 'Continue'

$target = Join-Path $env:LOCALAPPDATA 'GardenHub'
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.ExecutablePath -eq (Join-Path $target 'node.exe') } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath('Programs')) 'Garden Hub.lnk')
Remove-ItemProperty -ErrorAction SilentlyContinue -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'GardenHub'
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue 'HKCU:\Software\Classes\AppUserModelId\GardenHub.Desktop'
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue 'HKCU:\Software\Classes\garden-hub'
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $target
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $env:LOCALAPPDATA 'garden-hub\notify.json')
Write-Output 'Garden Hub is removed.'
