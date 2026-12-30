param(
  [int]$FakeLatencyMs = 0,
  [int]$Port = 8787
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$serverUrl = "ws://127.0.0.1:$Port"

Write-Host "Starting WatchParty local room server on $serverUrl ..." -ForegroundColor Cyan
$env:HOST = "127.0.0.1"
$env:PORT = "$Port"
$serverProc = Start-Process -FilePath "node" -ArgumentList @("packages/server/dist/src/index.js") -WorkingDirectory $root -PassThru

Start-Sleep -Milliseconds 700

$electronExe = Join-Path $root "node_modules\.bin\electron.cmd"
if (-not (Test-Path $electronExe)) {
  $electronExe = Join-Path $root "packages\app\node_modules\.bin\electron.cmd"
}

$appDir = Join-Path $root "packages\app"
$aliceArgs = @($appDir, "--profile=alice", "--name=Alice", "--server=$serverUrl", "--fake-latency=$FakeLatencyMs")
$bobArgs = @($appDir, "--profile=bob", "--name=Bob", "--server=$serverUrl", "--fake-latency=$FakeLatencyMs")

Write-Host "Launching Alice instance (fake latency: ${FakeLatencyMs}ms)..." -ForegroundColor Green
Start-Process -FilePath $electronExe -ArgumentList $aliceArgs -WorkingDirectory $root | Out-Null

Start-Sleep -Milliseconds 500

Write-Host "Launching Bob instance (fake latency: ${FakeLatencyMs}ms)..." -ForegroundColor Green
Start-Process -FilePath $electronExe -ArgumentList $bobArgs -WorkingDirectory $root | Out-Null

Write-Host ""
Write-Host "Both test windows are open!" -ForegroundColor Yellow
Write-Host "1. In Alice: click 'Create Room', copy the passkey, pick a video, click 'Open in VLC'."
Write-Host "2. In Bob: paste the passkey, click 'Join', pick the same video, click 'Open in VLC'."
Write-Host "3. Close this PowerShell window or press Enter to stop the local room server."
Read-Host | Out-Null

if ($serverProc -and -not $serverProc.HasExited) {
  Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
  Write-Host "Local room server stopped."
}
