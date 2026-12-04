#!/usr/bin/env bash
# Infinity Agent Web UI launcher — macOS / Linux (web.bat is the Windows one).
set -e
cd "$(dirname "$0")"

if ! command -v bun >/dev/null 2>&1; then
  echo "Bun runtime not found on PATH."
  echo "Install it with:  curl -fsSL https://bun.sh/install | bash"
  echo "Then reopen the terminal and run ./web.sh again."
  exit 1
fi

if [ ! -f config.json ] && [ -f config.example.json ]; then
  cp config.example.json config.json
  echo "Created config.json from config.example.json with default settings."
fi

IA_PORT="${IA_PORT:-8788}"

# Free the port if something is already listening on it.
PIDS=""
if command -v lsof >/dev/null 2>&1; then
  PIDS=$(lsof -ti tcp:"$IA_PORT" 2>/dev/null || true)
fi
if [ -n "$PIDS" ]; then
  echo "Port $IA_PORT is in use by PID(s) $(echo $PIDS | tr '\n' ' '), killing..."
  kill $PIDS 2>/dev/null || true
  sleep 1
fi

echo ""
echo "  Infinity Agent Web UI"
echo "  http://127.0.0.1:$IA_PORT"
echo "  Press Ctrl+C to stop."
echo ""

URL="http://127.0.0.1:$IA_PORT"
if command -v open >/dev/null 2>&1; then
  open "$URL" >/dev/null 2>&1 || true        # macOS
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL" >/dev/null 2>&1 || true    # Linux desktop
fi

# exec so Ctrl+C goes straight to the server.
exec bun run src/server/index.ts "$@"
