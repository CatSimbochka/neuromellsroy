import logging
import discord
from bot.config import config
from bot.services.ai import ask_llm
from bot.voice_manager import join_voice, leave_voice

logging.basicConfig(level=logging.INFO)


class _IgnoreNoisyVoicePacketsFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        if "Received unexpected rtcp packet" in msg:
            return False
        if "An exception occurred while decoding voice packets" in msg:
            return False
        return True


reader_logger = logging.getLogger("discord.voice.receive.reader")
reader_logger.addFilter(_IgnoreNoisyVoicePacketsFilter())
logging.getLogger("discord.opus").setLevel(logging.ERROR)

intents = discord.Intents.default()
intents.guilds = True
intents.voice_states = True

bot_kwargs: dict = {"intents": intents}
if config.discord_guild_id is not None:
    bot_kwargs["debug_guilds"] = [config.discord_guild_id]

bot = discord.Bot(**bot_kwargs)

# Per-guild/user chat history for /ask
chat_histories: dict[int, list[dict[str, str]]] = {}


def split_message(text: str, max_length: int = 1950) -> list[str]:
    if len(text) <= max_length:
        return [text]
    return [text[i : i + max_length] for i in range(0, len(text), max_length)]


@bot.event
async def on_ready() -> None:
    print(f"Logged in as {bot.user} (ID: {bot.user.id})")


@bot.event
async def on_application_command_error(
    ctx: discord.ApplicationContext, error: discord.DiscordException
) -> None:
    print(f"Command error in /{ctx.command}: {error}")
    msg = f"Ошибка: {error}"
    if ctx.response.is_done():
        await ctx.followup.send(msg, ephemeral=True)
    else:
        await ctx.respond(msg, ephemeral=True)


@bot.slash_command(
    name="voice",
    description="Зайти в твой голосовой канал и отвечать на вопросы голосом",
)
async def voice_cmd(ctx: discord.ApplicationContext) -> None:
    if ctx.guild is None:
        await ctx.respond("Эту команду можно использовать только на сервере.", ephemeral=True)
        return
    await join_voice(ctx)


@bot.slash_command(
    name="leave",
    description="Выйти из голосового канала",
)
async def leave_cmd(ctx: discord.ApplicationContext) -> None:
    if ctx.guild is None:
        await ctx.respond("Эту команду можно использовать только на сервере.", ephemeral=True)
        return
    left = await leave_voice(ctx.guild.id)
    if left:
        await ctx.respond("Вышел из голосового канала.")
    else:
        await ctx.respond("Я сейчас не в голосовом канале.", ephemeral=True)


@bot.slash_command(
    name="ask",
    description="Задать вопрос боту и получить ответ в чате",
)
@discord.option(
    "question",
    description="Твой вопрос",
    required=True,
    max_length=1500,
)
async def ask_cmd(ctx: discord.ApplicationContext, question: str) -> None:
    await ctx.defer()

    key = ctx.guild.id if ctx.guild else ctx.author.id
    history = chat_histories.setdefault(key, [])

    try:
        answer = await ask_llm(question, history)
    except Exception as exc:
        await ctx.followup.send(f"Ошибка при обращении к ИИ: {exc}")
        return

    history.append({"role": "user", "content": question})
    history.append({"role": "assistant", "content": answer})
    if len(history) > 10:
        del history[: len(history) - 10]

    parts = split_message(answer)
    await ctx.followup.send(parts[0])
    for part in parts[1:]:
        await ctx.followup.send(part)


if __name__ == "__main__":
    try:
        bot.run(config.discord_token)
    except discord.Forbidden as exc:
        print(
            "Ошибка доступа Discord (403 / 50001 Missing Access). "
            "Проверь, что бот приглашён на сервер со scope 'bot' И 'applications.commands', "
            "и что DISCORD_GUILD_ID в .env верный."
        )
        raise exc
