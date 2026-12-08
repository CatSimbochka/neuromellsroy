#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "Файл .env не найден! Скопируй .env.example в .env и заполни токены."
  exit 1
fi

exec node src/index.js
