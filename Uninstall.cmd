@echo off
rem Removes PAB from Claude and deletes its installed files.
setlocal
title PAB uninstall
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\windows\setup.ps1" --uninstall %*
set "code=%ERRORLEVEL%"
echo.
pause
exit /b %code%
