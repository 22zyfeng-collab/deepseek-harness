@echo off
pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0PersonalRuntime.ps1" update
exit /b %ERRORLEVEL%
