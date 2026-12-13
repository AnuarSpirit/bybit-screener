#!/usr/bin/env bash
# Запуск скринера: локальный сервер + открытие в браузере.
cd "$(dirname "$0")" || exit 1
PORT="${PORT:-8787}"
URL="http://localhost:$PORT"

echo "Скринер: $URL   (Ctrl+C — остановить)"
(sleep 1 && xdg-open "$URL" >/dev/null 2>&1) &
exec python3 -m http.server "$PORT" --bind 127.0.0.1
