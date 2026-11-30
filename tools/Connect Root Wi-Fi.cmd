@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0connect-root-wifi.ps1" %*
if errorlevel 1 pause
