# gemini-bridge watchdog - single health check per 5-minute trigger, zero idle memory.
$ErrorActionPreference = 'SilentlyContinue'

$root   = Split-Path -Parent $PSCommandPath
$state  = Join-Path $root '.gemini-bridge'
$log    = Join-Path $state 'watchdog.log'
$status = Join-Path $state 'STATUS.txt'
$paused = Join-Path $state 'PAUSED'
$health = 'http://127.0.0.1:8788/health'

function Write-Log([string]$m) { Add-Content -Path $log -Value ('{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $m) }
function Test-Api { try { return ((Invoke-WebRequest -Uri $health -TimeoutSec 6 -UseBasicParsing).StatusCode -eq 200) } catch { return $false } }

if (-not (Test-Path $state)) { New-Item -ItemType Directory -Path $state -Force | Out-Null }

if (Test-Path $paused) {
    Set-Content -Path $status -Value ('PAUSED - stopped by user ({0:yyyy-MM-dd HH:mm:ss})' -f (Get-Date))
    exit
}

if (Test-Api) {
    Set-Content -Path $status -Value ('OK - healthy, last check {0:yyyy-MM-dd HH:mm:ss}' -f (Get-Date))
    exit
}

Write-Log 'DOWN detected - restarting'
$conn = Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue
if ($conn) { Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
schtasks /Run /TN 'gemini-bridge' | Out-Null
Start-Sleep -Seconds 3

if (Test-Api) {
    Write-Log 'restart OK'
    Set-Content -Path $status -Value ('RESTARTED - back up {0:yyyy-MM-dd HH:mm:ss}' -f (Get-Date))
} else {
    Write-Log 'restart FAILED'
    Set-Content -Path $status -Value ('DOWN - restart failed {0:yyyy-MM-dd HH:mm:ss}; see server.log' -f (Get-Date))
}

if ((Test-Path $log) -and ((Get-Item $log).Length -gt 524288)) {
    Get-Content $log -Tail 500 | Set-Content $log
}
