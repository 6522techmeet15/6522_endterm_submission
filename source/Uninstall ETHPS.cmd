@echo off
rem Double-click to remove ETHPS from this computer (Windows may warn that it is not signed: More info,
rem then Run anyway). It opens a page in your browser that asks what to keep (your settings, the local
rem model, the tools ETHPS installed) before it removes anything (#328). Keep this window open until it is done.
call "%~dp0ethps.cmd" uninstall-page
if errorlevel 1 pause
