@echo off
title gemini-bridge - OAuth Credentials
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
powershell -NoProfile -Command "$cfg = Get-Content '%ROOT%\config.json' -Raw | ConvertFrom-Json; $s = Get-Content '%ROOT%\.gemini-bridge\auth-state.json' -Raw | ConvertFrom-Json; $base = if ($cfg.publicBaseUrl) { $cfg.publicBaseUrl.TrimEnd('/') } else { 'http://127.0.0.1:' + $cfg.port }; Write-Host ''; Write-Host ('MCP URL:          ' + $base + '/mcp'); Write-Host ('Client ID:        ' + $s.defaultClient.client_id); Write-Host ('Client Secret:    ' + $s.defaultClient.client_secret); Write-Host ('Approve Passcode: ' + $s.approveSecret); Write-Host ''"
pause
