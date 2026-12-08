import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import numpy as np
from dotenv import load_dotenv
from faster_whisper import WhisperModel

load_dotenv()

HOST = os.getenv("STT_HOST", "127.0.0.1")
PORT = int(os.getenv("STT_PORT", "8765"))
MODEL_SIZE = os.getenv("WHISPER_MODEL", "small").strip() or "small"
INITIAL_PROMPT = os.getenv(
    "WHISPER_PROMPT",
    "Меллстрой, Дискорд, стрим, чел, пенис, катка, микрофон, прикол, норм, бро.",
).strip()

print(f"[STT] Loading local Whisper model '{MODEL_SIZE}' (CPU, int8)...", flush=True)
_model = WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8")
print(f"[STT] Local Whisper model '{MODEL_SIZE}' ready on http://{HOST}:{PORT}", flush=True)


class SttHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        return

    def do_GET(self) -> None:
        if self.path == "/health":
            body = json.dumps({"status": "ok", "model": MODEL_SIZE}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self) -> None:
        if self.path != "/transcribe":
            self.send_response(404)
            self.end_headers()
            return

        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b""
        pcm = raw[44:] if raw[:4] == b"RIFF" else raw

        if len(pcm) < 3200:
            body = json.dumps({"text": ""}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        audio_np = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        segments, _ = _model.transcribe(
            audio_np,
            language="ru",
            beam_size=5,
            vad_filter=True,
            initial_prompt=INITIAL_PROMPT,
            condition_on_previous_text=False,
        )
        text = " ".join(seg.text.strip() for seg in segments).strip()

        body = json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), SttHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
