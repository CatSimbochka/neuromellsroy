import asyncio
import threading
import time
import warnings
from dataclasses import dataclass, field
import discord
from discord.opus import OPUS_SILENCE, OpusError, PacketDecoder
from discord.sinks import Filters, Sink
from discord.voice import VoiceClient
from discord.voice.receive.reader import PacketDecryptor

try:
    import davey
except ImportError:
    davey = None


def _patch_pycord_decrypt_rtp() -> None:
    """Fixes py-cord 2.8.1 returning None when DAVE session is not ready yet."""

    def _fixed_decrypt_rtp(self: PacketDecryptor, packet) -> bytes:
        state = self.client._connection
        dave = state.dave_session
        raw_payload = self._decryptor_rtp(packet)

        if dave is not None and dave.ready and davey is not None:
            uid = state.ssrc_user_map.get(packet.ssrc)
            if uid:
                try:
                    decrypted_audio = dave.decrypt(uid, davey.MediaType.audio, raw_payload)
                    if packet.extended:
                        offset = packet.update_extended_header(decrypted_audio)
                        packet.decrypted_data = decrypted_audio[offset:]
                    else:
                        packet.decrypted_data = decrypted_audio
                    return packet.decrypted_data
                except Exception:
                    packet.decrypted_data = OPUS_SILENCE
                    return packet.decrypted_data

        if packet.extended:
            offset = packet.update_extended_header(raw_payload)
            packet.decrypted_data = raw_payload[offset:]
        else:
            packet.decrypted_data = raw_payload
        return packet.decrypted_data

    PacketDecryptor.decrypt_rtp = _fixed_decrypt_rtp  # type: ignore[method-assign]

    orig_decode_packet = PacketDecoder._decode_packet

    def _safe_decode_packet(self: PacketDecoder, packet):
        try:
            return orig_decode_packet(self, packet)
        except OpusError:
            return packet, b""

    PacketDecoder._decode_packet = _safe_decode_packet  # type: ignore[method-assign]


_patch_pycord_decrypt_rtp()

from bot.services.ai import ask_llm, transcribe_audio
from bot.services.audio import (
    compute_rms_energy,
    downsample_48k_stereo_to_16k_mono,
    pcm_to_wav,
    play_mp3_bytes,
)
from bot.services.tts import synthesize_speech

MIN_PCM_BYTES_48K_STEREO = int(48000 * 4 * 0.6)  # ~0.6 seconds
MIN_RMS_ENERGY = 0.008
SILENCE_TIMEOUT_SEC = 1.2
MAX_HISTORY_MESSAGES = 10


class VoiceListenerSink(Sink):
    """Streaming Py-cord Sink that buffers per-user PCM audio with thread-safe access."""

    __sink_listeners__: list[tuple[str, str]] = []

    def __init__(self, session: "VoiceSession") -> None:
        super().__init__()
        self.session = session
        self._lock = threading.Lock()
        self._buffers: dict[int, bytearray] = {}
        self._last_seen: dict[int, float] = {}
        self._seen_users: set[int] = set()

    def walk_children(self):
        return iter(())

    def is_opus(self) -> bool:
        return False

    @Filters.container
    def write(self, data: object, user: object) -> None:
        if self.session.destroyed or self.session.is_busy:
            return

        user_id = getattr(user, "id", user)
        if user_id is None:
            user_id = 0
        if not isinstance(user_id, int):
            return
        if getattr(user, "bot", False):
            return

        pcm_bytes = getattr(data, "pcm", data)
        if not pcm_bytes:
            return

        now = time.monotonic()
        with self._lock:
            if user_id not in self._seen_users:
                self._seen_users.add(user_id)
                print(f"[Voice][{self.session.guild_id}] Receiving audio from user {user_id} ({len(pcm_bytes)} bytes)")
            buf = self._buffers.get(user_id)
            if buf is None:
                buf = bytearray()
                self._buffers[user_id] = buf
            buf.extend(pcm_bytes)
            self._last_seen[user_id] = now

    def pop_ready_utterances(self) -> list[tuple[int, bytes]]:
        now = time.monotonic()
        ready: list[tuple[int, bytes]] = []
        with self._lock:
            expired_users = [
                uid
                for uid, ts in self._last_seen.items()
                if now - ts >= SILENCE_TIMEOUT_SEC and uid in self._buffers
            ]
            for uid in expired_users:
                pcm = bytes(self._buffers.pop(uid))
                self._last_seen.pop(uid, None)
                if pcm:
                    ready.append((uid, pcm))
        return ready

    def clear_buffers(self) -> None:
        with self._lock:
            self._buffers.clear()
            self._last_seen.clear()

    def cleanup(self) -> None:
        self.finished = True
        self.clear_buffers()


@dataclass
class VoiceSession:
    guild_id: int
    vc: VoiceClient
    loop: asyncio.AbstractEventLoop
    history: list[dict[str, str]] = field(default_factory=list)
    is_busy: bool = False
    destroyed: bool = False
    sink: VoiceListenerSink | None = None
    watcher_task: asyncio.Task | None = None

    def push_history(self, role: str, content: str) -> None:
        self.history.append({"role": role, "content": content})
        if len(self.history) > MAX_HISTORY_MESSAGES:
            del self.history[: len(self.history) - MAX_HISTORY_MESSAGES]


sessions: dict[int, VoiceSession] = {}


async def _handle_utterance(session: VoiceSession, user_id: int, pcm_48k_stereo: bytes) -> None:
    if session.destroyed or session.is_busy:
        return
    if len(pcm_48k_stereo) < MIN_PCM_BYTES_48K_STEREO:
        print(f"[Voice][{session.guild_id}] Ignored short audio ({len(pcm_48k_stereo)} bytes)")
        return

    pcm_16k_mono = downsample_48k_stereo_to_16k_mono(pcm_48k_stereo)
    rms = compute_rms_energy(pcm_16k_mono)
    if rms < MIN_RMS_ENERGY:
        print(f"[Voice][{session.guild_id}] Ignored quiet audio (rms={rms:.4f})")
        return

    session.is_busy = True
    try:
        print(f"[Voice][{session.guild_id}] Transcribing {len(pcm_16k_mono)} bytes locally with Whisper...")
        wav_bytes = pcm_to_wav(pcm_16k_mono, sample_rate=16000, channels=1)
        transcript = await transcribe_audio(wav_bytes)
        if not transcript or len(transcript) < 2:
            return

        print(f"[Voice][{session.guild_id}] User {user_id}: {transcript}")

        reply = await ask_llm(transcript, session.history)
        print(f"[Voice][{session.guild_id}] Bot: {reply}")

        session.push_history("user", transcript)
        session.push_history("assistant", reply)

        if session.destroyed or not session.vc.is_connected():
            return

        mp3_bytes = await synthesize_speech(reply)
        if session.destroyed or not session.vc.is_connected():
            return

        await play_mp3_bytes(session.vc, mp3_bytes, session.loop)
    except Exception as exc:
        print(f"[Voice][{session.guild_id}] Error handling utterance: {exc}")
    finally:
        if session.sink is not None:
            session.sink.clear_buffers()
        session.is_busy = False


async def _silence_watcher(session: VoiceSession) -> None:
    last_secret_key: bytes | None = bytes(session.vc.secret_key) if session.vc.secret_key else None
    last_ssrc_count: int = -1
    last_dave_ready: bool | None = None
    try:
        while not session.destroyed:
            await asyncio.sleep(0.15)

            # Sync reader secret_key if Discord voice reconnected and rotated the key
            current_key = bytes(session.vc.secret_key) if session.vc.secret_key else None
            reader = getattr(session.vc, "_reader", None)
            if current_key and current_key != last_secret_key and reader is not None:
                reader.update_secret_key(current_key)
                last_secret_key = current_key
                print(f"[Voice][{session.guild_id}] Updated reader secret_key after voice reconnect")

            conn = getattr(session.vc, "_connection", None)
            if conn is not None:
                ssrc_map = getattr(conn, "ssrc_user_map", {})
                dave = getattr(conn, "dave_session", None)
                dave_ready = getattr(dave, "ready", None)
                if len(ssrc_map) != last_ssrc_count or dave_ready != last_dave_ready:
                    last_ssrc_count = len(ssrc_map)
                    last_dave_ready = dave_ready
                    print(
                        f"[Voice][{session.guild_id}] SSRC map updated: {dict(ssrc_map)}, "
                        f"dave_ready={dave_ready}"
                    )

            if not session.vc.is_connected() or session.is_busy or session.sink is None:
                continue

            ready = session.sink.pop_ready_utterances()
            for user_id, pcm in ready:
                if session.destroyed:
                    break
                await _handle_utterance(session, user_id, pcm)
    except asyncio.CancelledError:
        pass
    except Exception as exc:
        print(f"[Voice][{session.guild_id}] Watcher crashed: {exc}")


async def join_voice(ctx: discord.ApplicationContext) -> None:
    voice_state = getattr(ctx.author, "voice", None)
    channel = getattr(voice_state, "channel", None)
    if channel is None:
        await ctx.respond("Сначала зайди в голосовой канал!", ephemeral=True)
        return

    perms = channel.permissions_for(ctx.guild.me)
    if not perms.connect or not perms.speak:
        await ctx.respond(
            "У меня нет прав подключаться или говорить в этом голосовом канале.",
            ephemeral=True,
        )
        return

    await ctx.defer()

    guild_id = ctx.guild.id
    if guild_id in sessions:
        await leave_voice(guild_id)

    try:
        vc: VoiceClient = await channel.connect(cls=VoiceClient)
    except Exception as exc:
        await ctx.followup.send(f"Не удалось подключиться к голосовому каналу: {exc}")
        return

    # Send Speaking + Opus silence frames so Discord registers UDP activity for receiving audio
    try:
        ws = getattr(getattr(vc, "_connection", None), "ws", None)
        if ws is not None:
            await ws.speak(discord.SpeakingState.voice)
        for _ in range(3):
            vc.send_audio_packet(b"\xf8\xff\xfe", encode=False)
        if ws is not None:
            await ws.speak(discord.SpeakingState.none)
    except Exception:
        pass

    loop = asyncio.get_running_loop()
    session = VoiceSession(guild_id=guild_id, vc=vc, loop=loop)
    sink = VoiceListenerSink(session)
    sink.vc = vc
    session.sink = sink
    sessions[guild_id] = session

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        vc.start_recording(sink, lambda _err=None: None)

    session.watcher_task = loop.create_task(_silence_watcher(session))
    dave_status = " (DAVE E2EE активен)" if vc.is_dave_connection() else ""
    await ctx.followup.send(f"Зашёл в **{channel.name}**{dave_status}. Говорите — я слушаю!")


async def leave_voice(guild_id: int) -> bool:
    session = sessions.pop(guild_id, None)
    if session is None:
        return False

    session.destroyed = True

    if session.watcher_task is not None:
        session.watcher_task.cancel()

    try:
        if session.vc.is_recording():
            session.vc.stop_recording()
    except Exception:
        pass

    try:
        if session.vc.is_playing():
            session.vc.stop()
    except Exception:
        pass

    try:
        if session.vc.is_connected():
            await session.vc.disconnect(force=True)
    except Exception:
        pass

    return True
