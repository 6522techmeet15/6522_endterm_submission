@echo off
rem Double-click to install ETHPS on Windows. The first time, Windows may warn that it is from an
rem unknown publisher (it is not signed): click More info, then Run anyway. It finds Node.js 22, or
rem downloads it for your user only (no admin rights), then opens the setup in your browser. Keep this window
rem open until setup is finished.
set "ETHPS_INSTALL_NODE=yes"
call "%~dp0ethps.cmd" setup-page
if errorlevel 1 pause
