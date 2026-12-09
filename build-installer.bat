@echo off
setlocal
cd /d "%~dp0"
title iGateX installer build
where node >nul 2>nul
if errorlevel 1 goto nonode
where npm >nul 2>nul
if errorlevel 1 goto nonode

echo [1/2] Downloading parts (first time takes a few minutes)...
call npm install --no-audit --no-fund
if errorlevel 1 goto npmfail

echo [2/2] Building the installer...
if exist dist-installer rmdir /s /q dist-installer
set CSC_IDENTITY_AUTO_DISCOVERY=false
call npx --no-install electron-builder --win nsis --publish never
if errorlevel 1 goto buildfail
if not exist "dist-installer\iGateX-Setup-*.exe" goto buildfail
echo.
echo Done. Run the iGateX-Setup-*.exe in the folder that opens next.
start "" "dist-installer"
pause
exit /b 0

:nonode
echo Node.js was not found.
echo Install the LTS version from https://nodejs.org/ and then run build-installer.bat again.
pause
exit /b 1

:npmfail
echo.
echo Failed to download parts. Check the internet connection and run build-installer.bat again.
pause
exit /b 1

:buildfail
echo.
echo Failed to build the installer.
echo If the text above says "Cannot create symbolic link", right-click build-installer.bat and choose "Run as administrator",
echo or turn on Developer Mode (Settings - System - For developers), then run it again.
echo Otherwise please send me the text shown above as it is.
pause
exit /b 1
