@echo off
setlocal
cd /d "%~dp0"

REM Portable launcher: uses system Python 3.10+ (standard library only).
set "PY="
py -3 -c "import sys;raise SystemExit(0 if sys.version_info>=(3,10) else 1)" >nul 2>&1
if not errorlevel 1 set "PY=py -3"
if not defined PY (
    python -c "import sys;raise SystemExit(0 if sys.version_info>=(3,10) else 1)" >nul 2>&1
    if not errorlevel 1 set "PY=python"
)
if not defined PY (
    echo [ERROR] Python 3.10+ not found.
    echo Install Python from https://www.python.org/ and enable "Add Python to PATH".
    pause
    exit /b 1
)

if not exist "scripts\kanban_server.py" (
    echo [ERROR] scripts\kanban_server.py not found.
    pause
    exit /b 1
)

title Kanban Service

echo ==============================================
echo   Work Kanban (portable)
echo   Keep this window open while using the board.
echo   Close this window (X) or press Ctrl+C to stop.
echo ==============================================
echo.

%PY% "scripts\kanban_server.py" %*

echo.
echo Kanban service stopped.
pause
exit /b 0
