@echo off
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
title gemini-bridge
cd /d "%ROOT%"
echo Starting gemini-bridge on 127.0.0.1:8788 ...
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue) { 'ALREADY RUNNING on port 8788' } else { Start-Process -FilePath 'node' -ArgumentList 'server.mjs' -WorkingDirectory '%ROOT%' -WindowStyle Hidden; Start-Sleep -Seconds 2; try { $r = Invoke-RestMethod 'http://127.0.0.1:8788/health' -TimeoutSec 5; 'STARTED: ' + ($r | ConvertTo-Json -Compress) } catch { 'FAILED TO START - check logs or run node server.mjs manually' } }"
