@echo off
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
title gemini-bridge - START
del "%ROOT%\.gemini-bridge\PAUSED" 2>nul
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue) { 'ALREADY RUNNING on 8788' } else { $hasTask = (schtasks /Query /TN gemini-bridge 2>$null); if ($LASTEXITCODE -eq 0) { schtasks /Run /TN gemini-bridge | Out-Null; Start-Sleep -Seconds 3 } else { Start-Process -FilePath 'node' -ArgumentList 'server.mjs' -WorkingDirectory '%ROOT%' -WindowStyle Hidden; Start-Sleep -Seconds 2 }; try { $r = Invoke-RestMethod 'http://127.0.0.1:8788/health' -TimeoutSec 5; 'STARTED: ' + ($r | ConvertTo-Json -Compress) } catch { 'NOT REACHABLE - check .gemini-bridge\server.log' } }"
