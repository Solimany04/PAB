@echo off
rem PAB one-click setup for Windows. Double-click this file.
setlocal
title PAB setup
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\windows\setup.ps1" %*
set "code=%ERRORLEVEL%"
echo.
if not "%code%"=="0" echo Setup did not finish. Read the messages above, fix the problem, and run Setup.cmd again.
pause
exit /b %code%
