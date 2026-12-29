"""Offline file STT. A disposable CUDA process owns exactly one checkpoint."""
import hmac
import multiprocessing as mp
import os
from pathlib import Path
import subprocess
import threading
import time
import wave

from audio_transport import UploadDeadline, completed_audio, decode_file, formats
from fastapi import FastAPI, HTTPException, Form, UploadFile, Request
from fastapi.responses import JSONResponse

MODELS = {
    "nvidia/parakeet-tdt-0.6b-v3": "541d1f99c6b0c3cd0b11a95167540bb8edefd82b",
    "moondream/parakeet-ultra": "73175eb7aeb0d82f1e2a6b53b3aabc10a90bcd0b",
}
KEY = os.environ["PHOTON_STT_KEY"]
if len(KEY) < 32:
    raise RuntimeError("Missing ASR key")
app = FastAPI(openapi_url=None)
gate = threading.Lock()


def decode(model, pipe):
    import moondream
    import numpy as np
    with moondream.photon(model, device="cuda") as engine:
        while True:
            try:
                pcm = pipe.recv_bytes()
            except EOFError:
                return
            samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
            pipe.send(engine.transcribe(audio=samples, sample_rate=16000, timestamps="word"))


class Runtime:
    child = None
    model = None
    timer = None

    def stop(self):
        if self.timer:
            self.timer.cancel()
        if self.child:
            self.conn.close()
            self.child.join(2)
            if self.child.is_alive():
                self.child.kill()
                self.child.join()
            self.child.close()
            self.child = self.model = None

    def expire(self):
        with gate:
            if time.monotonic() >= self.deadline:
                self.stop()

    def run(self, model, pcm, timeout=240):
        cutoff = time.monotonic() + timeout
        if model != self.model or not self.child.is_alive():
            self.stop()
            free = subprocess.check_output(["nvidia-smi", "--query-gpu=memory.free",
                                            "--format=csv,noheader,nounits"], timeout=5)
            if int(free) < 6200:
                raise HTTPException(503, "GPU busy")
            ctx = mp.get_context("spawn")
            conn, other = ctx.Pipe()
            child = ctx.Process(target=decode, args=(model, other), daemon=True)
            try:
                child.start()
            except Exception:
                conn.close()
                raise
            finally:
                other.close()
            self.conn, self.child, self.model = conn, child, model
        if self.timer:
            self.timer.cancel()
        # Cold model loading happens in the child. If it never reads the
        # first PCM buffer, even send_bytes can block. Killing that specific
        # process closes the far end during either a send or a partial reply.
        child = self.child
        watchdog = threading.Timer(max(0, cutoff - time.monotonic()), child.kill)
        watchdog.daemon = True
        watchdog.start()
        try:
            try:
                self.conn.send_bytes(pcm)
                result = self.conn.recv()
            finally:
                watchdog.cancel()
                watchdog.join()
            if time.monotonic() >= cutoff:
                raise TimeoutError
        except (EOFError, OSError):
            self.stop()
            raise HTTPException(503, "Photon worker unavailable") from None
        self.deadline = time.monotonic() + 120
        self.timer = threading.Timer(120, self.expire)
        self.timer.daemon = True
        self.timer.start()
        return result


runtime = Runtime()


@app.middleware("http")
async def authenticate(request: Request, call_next):
    if request.url.path != "/health" and not hmac.compare_digest(
        request.headers.get("authorization", "").encode(), ("Bearer " + KEY).encode()
    ):
        return JSONResponse({"error": "Unauthorized"}, status_code=401)
    return await call_next(request)


app.add_middleware(UploadDeadline)


@app.get("/health")
def health():
    return {"busy": gate.locked(), "loaded": runtime.model,
            "audio_formats": formats, "completed_audio": completed_audio.copy()}


@app.get("/v1/models")
def models():
    return {"audio_formats": formats, "data": [{"id": m, "object": "model", "revision": r} for m, r in MODELS.items()]}


@app.post("/v1/audio/transcriptions")
def transcribe(file: UploadFile, model: str = Form(...)):
    if model not in MODELS:
        raise HTTPException(400, "Unknown checkpoint")
    cache = Path(os.environ["HF_HOME"]) / "hub" / ("models--" + model.replace("/", "--"))
    if (cache / "refs/main").read_text().strip() != MODELS[model]:
        raise HTTPException(503, "Checkpoint changed")
    if not gate.acquire(blocking=False):
        raise HTTPException(429, "Busy")
    try:
        try:
            pcm, transport = decode_file(file.file)
        except (ValueError, EOFError, wave.Error, OSError):
            raise HTTPException(400, "Expected complete 16 kHz mono PCM16 WAV or FLAC") from None
        result = runtime.run(model, pcm)
        duration = len(pcm) / 32000
        segments = result["segments"]
        if result.get("text", "").strip() and not segments:
            raise HTTPException(502, "Missing timestamps")
        for segment in segments:
            for item in [segment, *segment.get("words", [])]:
                if (not 0 <= item["start"] <= item["end"] <= duration + 0.5
                        or item["start"] > duration):
                    raise HTTPException(502, "Invalid timestamps")
                item["end"] = min(item["end"], duration)
        completed_audio[transport] += 1
        return {"text": result.get("text", ""), "segments": segments,
                "model": model, "duration": duration, "language": result.get("language"),
                "metadata": {"transport": transport, "revision": MODELS[model], "engine": "photon", "runtime": "2.6.1"}}
    finally:
        gate.release()
