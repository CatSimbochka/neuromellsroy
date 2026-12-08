import aiohttp
from bot.config import config

FISH_TTS_URL = "https://api.fish.audio/v1/tts"


async def synthesize_speech(text: str) -> bytes:
    """Synthesizes MP3 speech from text using Fish Audio API (model: s3-pro-free)."""
    clean_text = text.strip()
    if not clean_text:
        raise ValueError("Cannot synthesize empty text.")

    payload: dict[str, str] = {
        "text": clean_text,
        "format": "mp3",
    }
    if config.fish_voice_id:
        payload["reference_id"] = config.fish_voice_id

    headers = {
        "Authorization": f"Bearer {config.fish_api_key}",
        "Content-Type": "application/json",
        "model": config.fish_model,
    }

    async with aiohttp.ClientSession() as session:
        async with session.post(
            FISH_TTS_URL,
            headers=headers,
            json=payload,
            timeout=aiohttp.ClientTimeout(total=60),
        ) as resp:
            if resp.status >= 400:
                err_text = await resp.text()
                raise RuntimeError(f"Fish Audio TTS error ({resp.status}): {err_text or resp.reason}")
            return await resp.read()
