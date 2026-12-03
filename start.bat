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

bun run src/index.ts %*
set "code=%ERRORLEVEL%"

if not "%code%"=="0" (
  echo Application exited with code %code%.
  pause
)

endlocal & exit /b %code%

