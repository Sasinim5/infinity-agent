@echo off
setlocal
cd /d "%~dp0"

where bun >nul 2>nul
if errorlevel 1 (
  echo Bun runtime not found on PATH. Install Bun first, then reopen the terminal.
  pause
  endlocal & exit /b 1
)

echo [1/3] Installing dev dependencies...
call bun install
if errorlevel 1 (
  echo Dependency install failed.
  pause
  endlocal & exit /b 1
)

echo [2/3] Type checking...
call bun run typecheck > typecheck.log 2>&1
set "typecheck_code=%errorlevel%"
type typecheck.log
if not "%typecheck_code%"=="0" (
  echo Type check failed. Errors saved to typecheck.log - send this file for fixing.
  pause
  endlocal & exit /b 1
)

echo Type check passed.
del /q typecheck.log >nul 2>nul

echo [3/3] Launching...
call start.bat %*
set "launch_code=%errorlevel%"
endlocal & exit /b %launch_code%
