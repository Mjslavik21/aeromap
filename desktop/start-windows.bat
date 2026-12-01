@echo off
setlocal
title AeroMap
cd /d "%~dp0.."

echo.
echo   AeroMap - drone mapping on your own computer
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js is not installed.
    echo Install the LTS version from https://nodejs.org and run this again.
    pause
    exit /b 1
)

if not exist "node_modules\" (
    echo First run: installing dependencies. This takes a minute...
    call npm install
    if errorlevel 1 goto :failed
)

if not exist "dist\index.cjs" (
    echo Building AeroMap...
    call npm run build
    if errorlevel 1 goto :failed
)

if not defined PORT set PORT=5000
set NODE_ENV=production
set AEROMAP_OPEN=1

echo AeroMap opens in your browser at http://localhost:%PORT%
echo Keep this window open while you work. Close it to stop AeroMap.
echo.
node dist\index.cjs
if errorlevel 1 pause
exit /b 0

:failed
echo.
echo [ERROR] Setup failed. See the messages above.
pause
exit /b 1
