@echo off
setlocal

REM Stop the local kanban service (scripts\kanban_server.py).
REM Normally you can just close the console window opened by start-kanban.bat.
REM This script is a fallback: it finds the process by command line and stops it.

echo Stopping kanban service...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*kanban_server.py*' -and ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') }); if ($p.Count -eq 0) { Write-Host '[INFO] kanban service is not running.'; exit 0 }; foreach ($x in $p) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }; Write-Host ('[OK] stopped ' + $p.Count + ' process(es).')"
exit /b 0
