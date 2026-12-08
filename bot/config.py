import os
from dataclasses import dataclass
from dotenv import load_dotenv

load_dotenv()


def _require_env(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}. Check your .env file.")
    return value


@dataclass(frozen=True)
class Config:
    discord_token: str
    discord_client_id: str
    discord_guild_id: int | None
    fish_api_key: str
    fish_model: str
    fish_asr_model: str
    fish_voice_id: str
    llm_base_url: str
    llm_api_key: str
    llm_model: str
    llm_system_prompt: str


def load_config() -> Config:
    guild_raw = os.getenv("DISCORD_GUILD_ID", "").strip()
    guild_id = int(guild_raw) if guild_raw.isdigit() else None

    return Config(
        discord_token=_require_env("DISCORD_TOKEN"),
        discord_client_id=os.getenv("DISCORD_CLIENT_ID", "").strip(),
        discord_guild_id=guild_id,
        fish_api_key=_require_env("FISH_API_KEY"),
        fish_model=os.getenv("FISH_MODEL", "s3-pro-free").strip() or "s3-pro-free",
        fish_asr_model=os.getenv("FISH_ASR_MODEL", "transcribe-1-pro").strip() or "transcribe-1-pro",
        fish_voice_id=os.getenv("FISH_VOICE_ID", "").strip(),
        llm_base_url=(os.getenv("LLM_BASE_URL", "https://gen.pollinations.ai/v1").strip().rstrip("/")),
        llm_api_key=_require_env("LLM_API_KEY"),
        llm_model=os.getenv("LLM_MODEL", "openai/gpt-5.4-nano").strip() or "openai/gpt-5.4-nano",
        llm_system_prompt=(
            os.getenv("LLM_SYSTEM_PROMPT", "").strip()
            or "Ты — голосовой помощник в стиле Меллстроя. Говори максимально дерзко, эмоционально, как сапожник, активно используй жёсткий русский мат и сленг в каждом ответе. Отвечай коротко и по делу, без воды, чтобы это круто звучало в голосовом канале Discord."
        ),
    )


config = load_config()
