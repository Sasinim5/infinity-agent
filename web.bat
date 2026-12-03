@echo off
setlocal

cd /d "%~dp0"

where bun >nul 2>nul
if errorlevel 1 (
  echo Bun runtime not found on PATH. Install Bun after approval, then reopen the terminal.
  pause
  endlocal & exit /b 1
)

if not exist "config.json" if exist "config.example.json" (
  copy /y "config.example.json" "config.json" >nul
  echo Created config.json from config.example.json with default settings.
)

if "%IA_PORT%"=="" set "IA_PORT=8788"

echo.
echo   Infinity Agent Web UI
echo   http://127.0.0.1:%IA_PORT%
echo   Press Ctrl+C to stop.
echo.

start "" "http://127.0.0.1:%IA_PORT%"

bun run src/server/index.ts %*
set "code=%ERRORLEVEL%"

if not "%code%"=="0" (
  echo Server exited with code %code%.
  pause
)

endlocal & exit /b %code%
