@echo off
title gemini-bridge - STOP
powershell -NoProfile -Command "$conns = Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue; if (-not $conns) { 'NOT RUNNING' } else { $conns | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue; 'STOPPED PID ' + $_.OwningProcess } }"
