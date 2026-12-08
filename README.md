# Discord Voice Bot (Python / Py-cord + Fish Audio `s3-pro-free` + Pollinations.ai)

Голосовой и текстовый Discord-бот на Python (`py-cord` + `davey`), который:
- Заходит в голосовой канал по `/voice` и выходит по `/leave`
- Слушает речь пользователей (с поддержкой Discord DAVE E2EE через `davey`), распознаёт её через Fish Audio ASR (`/v1/asr`), отправляет в LLM API (Pollinations.ai) и озвучивает голосом Меллстроя через Fish Audio TTS (`s3-pro-free`)
- Отвечает на вопросы в текстовом чате по команде `/ask`
