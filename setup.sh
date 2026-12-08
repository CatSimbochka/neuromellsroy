#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== Установка зависимостей для Linux ==="

if command -v apt-get >/dev/null 2>&1; then
  SUDO=""
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  fi
  echo "[1/4] Проверка системных пакетов (ffmpeg, python3, python3-venv)..."
  $SUDO apt-get update -y
  $SUDO apt-get install -y ffmpeg python3 python3-venv python3-pip curl ca-certificates
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Ошибка: Node.js не найден. Установи Node.js >= 20 (например, через NodeSource или nvm)."
  exit 1
fi

echo "[2/4] Установка Node.js зависимостей..."
npm install --omit=dev

echo "[3/4] Создание Python .venv и установка faster-whisper..."
python3 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements-stt.txt

echo "[4/4] Проверка .env..."
if [ ! -f .env ] && [ -f .env.example ]; then
  cp .env.example .env
  echo "Создан .env из .env.example — не забудь заполнить токены!"
fi

chmod +x start.sh
echo "=== Готово! Запускай бота командой: ./start.sh ==="
