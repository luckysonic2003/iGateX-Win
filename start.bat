@echo off
setlocal
cd /d "%~dp0"
title iGateX
if not exist "igatex.js" goto noext
where node >nul 2>nul
if errorlevel 1 goto nonode
echo Starting iGateX... (close this window or press Ctrl+C to stop)
node igatex.js --open --keep-awake
echo.
echo iGateX stopped.
pause
exit /b

:noext
echo igatex.js was not found.
echo Extract the zip file first (right-click - Extract All), then run start.bat in the extracted iGateX folder.
pause
exit /b 1

:nonode
echo Node.js was not found.
echo Install the LTS version from https://nodejs.org/ and then run start.bat again.
pause
exit /b 1
