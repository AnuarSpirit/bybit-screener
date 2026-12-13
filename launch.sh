#!/usr/bin/env bash
# Запуск из меню приложений: поднимает сервер в фоне (если ещё не запущен) и открывает браузер.
cd "$(dirname "$(readlink -f "$0")")" || exit 1
PORT="${PORT:-8787}"
URL="http://localhost:$PORT"

if ! curl -s -o /dev/null --max-time 1 "$URL"; then
  setsid python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 < /dev/null &
  for _ in $(seq 20); do
    curl -s -o /dev/null --max-time 1 "$URL" && break
    sleep 0.2
  done
fi
xdg-open "$URL" >/dev/null 2>&1 &
