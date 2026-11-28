@echo off
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
title gemini-bridge - STOP
if not exist "%ROOT%\.gemini-bridge" mkdir "%ROOT%\.gemini-bridge"
type nul > "%ROOT%\.gemini-bridge\PAUSED"
powershell -NoProfile -Command "$conns = Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue; if (-not $conns) { 'NOT RUNNING (watchdog paused)' } else { $conns | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue; 'STOPPED PID ' + $_.OwningProcess + ' (watchdog paused)' } }"
