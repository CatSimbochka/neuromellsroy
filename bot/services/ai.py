import asyncio
import os
import aiohttp
import numpy as np
from faster_whisper import WhisperModel
from bot.config import config

_whisper_model: WhisperModel | None = None


def _get_whisper_model() -> WhisperModel:
    global _whisper_model
    if _whisper_model is None:
        model_size = os.getenv("WHISPER_MODEL", "base").strip() or "base"
        print(f"[STT] Loading local Whisper model '{model_size}' (CPU, int8)...")
        _whisper_model = WhisperModel(model_size, device="cpu", compute_type="int8")
        print(f"[STT] Local Whisper model '{model_size}' loaded.")
    return _whisper_model


def _transcribe_sync(wav_bytes: bytes) -> str:
    model = _get_whisper_model()
    # Skip 44-byte WAV header and pass 16kHz mono float32 directly to bypass PyAV open()
    pcm_bytes = wav_bytes[44:] if wav_bytes[:4] == b"RIFF" else wav_bytes
    audio_np = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
    segments, _info = model.transcribe(
        audio_np,
        language="ru",
        beam_size=1,
        vad_filter=True,
    )
    return " ".join(seg.text.strip() for seg in segments).strip()


async def ask_llm(user_text: str, history: list[dict[str, str]] | None = None) -> str:
    """Sends a prompt to an OpenAI-compatible Chat Completions API (e.g. Pollinations.ai)."""
    messages: list[dict[str, str]] = [{"role": "system", "content": config.llm_system_prompt}]
    if history:
        messages.extend(history)
    messages.append({"role": "user", "content": user_text})

    headers = {
        "Authorization": f"Bearer {config.llm_api_key}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": config.llm_model,
        "messages": messages,
        "temperature": 0.8,
        "max_tokens": 400,
    }

    async with aiohttp.ClientSession() as session:
        async with session.post(
            f"{config.llm_base_url}/chat/completions",
            headers=headers,
            json=payload,
            timeout=aiohttp.ClientTimeout(total=45),
        ) as resp:
            if resp.status >= 400:
                err_text = await resp.text()
                raise RuntimeError(f"LLM API error ({resp.status}): {err_text or resp.reason}")
            data = await resp.json()

    reply = (
        data.get("choices", [{}])[0]
        .get("message", {})
        .get("content", "")
        .strip()
    )
    if not reply:
        raise RuntimeError("LLM API returned an empty response.")
    return reply


async def transcribe_audio(wav_bytes: bytes) -> str:
    """Transcribes WAV audio bytes locally on CPU using faster-whisper."""
    return await asyncio.to_thread(_transcribe_sync, wav_bytes)
