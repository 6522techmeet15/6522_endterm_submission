@echo off
rem ETHPS command for Windows: ethps ^<command^> (ethps help lists every command and option).
rem Finds Node.js 22.14 or newer (or offers to download it for this user only), then runs scripts\ethps\cli.mjs.
setlocal

set "ROOT=%~dp0"
set "NODE_VERSION=22.17.0"
set "NODE_ARCH=x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "NODE_ARCH=arm64"
set "ETHPS_NODE=%LOCALAPPDATA%\ethps\node-v%NODE_VERSION%-win-%NODE_ARCH%"

where node >nul 2>nul
if errorlevel 1 goto :ownnode
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=14)?0:1)"
if errorlevel 1 goto :ownnode
node "%ROOT%scripts\ethps\cli.mjs" %*
exit /b %errorlevel%

:ownnode
rem A Node.js that ETHPS downloaded before.
if exist "%ETHPS_NODE%\node.exe" goto :runown
echo ETHPS needs Node.js 22.14 or newer, and it was not found on this computer.
rem ETHPS_INSTALL_NODE=yes: Install ETHPS.cmd was double-clicked, which is the user's yes.
if /i "%ETHPS_INSTALL_NODE%"=="yes" goto :download
set /p "ANSWER=Download Node.js %NODE_VERSION% from nodejs.org for your user only? [Y/n] "
if /i "%ANSWER%"=="n" (
  echo Install Node.js 22 LTS from https://nodejs.org, open a new terminal, then run ethps again.
  exit /b 1
)

:download
rem The official zip, checked against its published checksum: no winget, no admin rights (#325).
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\ethps\install-node.ps1" -Version %NODE_VERSION% >nul
if errorlevel 1 exit /b 1
echo Node.js %NODE_VERSION% is installed in %ETHPS_NODE%.

:runown
rem The PATH as the user has it: nodeCommand() (components.mjs) registers Node's full path when it has no node.
if not defined ETHPS_USER_PATH set "ETHPS_USER_PATH=%PATH%"
set "PATH=%ETHPS_NODE%;%PATH%"
node "%ROOT%scripts\ethps\cli.mjs" %*
exit /b %errorlevel%
