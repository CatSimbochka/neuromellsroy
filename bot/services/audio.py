import asyncio
import audioop
import io
import os
import tempfile
import wave
import discord


def downsample_48k_stereo_to_16k_mono(pcm_48k_stereo: bytes) -> bytes:
    """Converts 48kHz stereo 16-bit signed LE PCM into 16kHz mono 16-bit signed LE PCM."""
    mono = audioop.tomono(pcm_48k_stereo, 2, 0.5, 0.5)
    resampled, _ = audioop.ratecv(mono, 2, 1, 48000, 16000, None)
    return resampled


def compute_rms_energy(pcm_bytes: bytes) -> float:
    """Returns normalized RMS energy (0.0 .. 1.0) of 16-bit signed LE PCM."""
    if not pcm_bytes:
        return 0.0
    return audioop.rms(pcm_bytes, 2) / 32768.0


def pcm_to_wav(pcm_bytes: bytes, sample_rate: int = 16000, channels: int = 1) -> bytes:
    """Wraps 16-bit PCM bytes into a standard WAV file buffer."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm_bytes)
    return buf.getvalue()


async def play_mp3_bytes(
    vc: discord.voice.VoiceClient,
    mp3_bytes: bytes,
    loop: asyncio.AbstractEventLoop,
) -> None:
    """Plays MP3 bytes through a Py-cord VoiceClient and waits until playback finishes."""
    done = asyncio.Event()
    playback_error: list[Exception] = []

    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp:
        tmp.write(mp3_bytes)
        tmp_path = tmp.name

    print(f"[TTS] Playing {len(mp3_bytes)} bytes from {tmp_path}...")

    def _after(err: Exception | None) -> None:
        if err is not None:
            playback_error.append(err)
        loop.call_soon_threadsafe(done.set)

    try:
        source = discord.FFmpegPCMAudio(tmp_path)
        if vc.is_playing():
            vc.stop()
        vc.play(source, after=_after)
        await done.wait()
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass

    if playback_error:
        raise playback_error[0]
