# Discord Voice Bot (Python / Py-cord + Fish Audio `s3-pro-free` + Pollinations.ai)

Голосовой и текстовый Discord-бот на Python (`py-cord` + `davey`), который:
- Заходит в голосовой канал по `/voice` и выходит по `/leave`
- Слушает речь пользователей (с поддержкой Discord DAVE E2EE через `davey`), распознаёт её через Fish Audio ASR (`/v1/asr`), отправляет в LLM API (Pollinations.ai) и озвучивает голосом Меллстроя через Fish Audio TTS (`s3-pro-free`)
- Отвечает на вопросы в текстовом чате по команде `/ask`

## Требования

- **Python 3.11+** (установлен в `.venv`)
- **FFmpeg** в `PATH`

## Установка (уже выполнена в `.venv`)

```bash
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

## Запуск

```bash
.\.venv\Scripts\python.exe main.py
```

## Если возникает ошибка `50001 Missing Access` при регистрации команд

1. В [Discord Developer Portal](https://discord.com/developers/applications) откройте **OAuth2 -> URL Generator**.
2. Отметьте галочки **`bot`** и **`applications.commands`**.
3. В правах бота выберите `Connect`, `Speak`, `Send Messages`, `Use Application Commands`.
4. Перейдите по сгенерированной ссылке и повторно добавьте бота на нужный сервер (проверьте, что `DISCORD_GUILD_ID` в `.env` совпадает с ID этого сервера, либо оставьте `DISCORD_GUILD_ID` пустым для глобальной регистрации).
