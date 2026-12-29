"""Private, file-only OpenAI-compatible GigaAM v4 service for Mycelia and Omi."""

import hashlib
import hmac
import threading
import time
import wave
from contextlib import asynccontextmanager
from pathlib import Path

import gigaam
import numpy as np
import torch
from audio_transport import UploadDeadline, completed_audio, decode_file, formats
from fastapi import FastAPI, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse

MODEL = "gigaam-v4-rnnt"
REVISION = "323ca6982c2238f9a7dd728e769dce09e1bcb908"
RATE = 16000
gate = threading.Lock()


@asynccontextmanager
async def startup(app):
    token = Path("/run/secrets/asr").read_bytes().strip()
    if len(token) < 32:
        raise RuntimeError("Missing ASR key")
    app.state.auth = b"Bearer " + token
    for line in Path("models.sha256").read_text().splitlines():
        expected, name = line.split()
        with open(name, "rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise RuntimeError(f"Invalid checkpoint: {name}")
    # The pinned longform API loads a filename with ffmpeg. This process only
    # accepts validated PCM and passes the tensor directly to its segmenter.
    gigaam.vad_utils.load_audio = lambda tensor: tensor
    app.state.vad = gigaam.load_model("vad", download_root="weights", device="cuda")
    app.state.asr = gigaam.load_model("v4_rnnt", download_root="weights", device="cuda")
    # Both heads use the same encoder. Only decode the formatted transcript.
    del app.state.asr.heads["raw"], app.state.asr.decodings["raw"]
    print(f"[READY] {MODEL} {torch.cuda.get_device_name()}", flush=True)
    yield


app = FastAPI(lifespan=startup, openapi_url=None)


@app.middleware("http")
async def authenticate(request: Request, call_next):
    if request.url.path != "/health" and not hmac.compare_digest(
        request.headers.get("authorization", "").encode(), app.state.auth
    ):
        return JSONResponse({"error": "Unauthorized"}, status_code=401)
    return await call_next(request)


app.add_middleware(UploadDeadline)


@app.get("/health")
def health():
    return {
        "ready": True,
        "model": MODEL,
        "busy": gate.locked(),
        "audio_formats": formats,
        "completed_audio": completed_audio.copy(),
    }


@app.get("/v1/models")
def models():
    return {
        "audio_formats": formats,
        "data": [{"object": "model", "id": MODEL, "revision": REVISION}],
    }


def read_pcm(source):
    try:
        pcm, transport = decode_file(source)
        return torch.from_numpy(
            np.frombuffer(pcm, "<i2").astype("float32") / 32768
        ), transport
    except (EOFError, ValueError, wave.Error, OSError):
        raise HTTPException(
            400, "Expected complete mono PCM16 WAV or FLAC at 16 kHz, up to one hour"
        ) from None


def timed_segments(result, duration):
    segments = []
    for s in result.segments:
        text = s.text.strip()
        if not text:
            continue
        if not 0 <= s.start < s.end <= duration + 0.001 or s.start >= duration:
            raise HTTPException(502, "Invalid segment times")
        end = min(s.end, duration)
        words = []
        for w in s.words or []:
            if not 0 <= w.start <= w.end <= duration + 0.1:
                raise HTTPException(502, "Invalid word times")
            words.append(
                {
                    "word": w.text,
                    "start": min(end, max(s.start, w.start)),
                    "end": min(end, max(s.start, w.end)),
                }
            )
        segments.append(
            {
                "id": len(segments),
                "start": s.start,
                "end": end,
                "text": text,
                "words": words,
            }
        )
    return segments


@app.post("/v1/audio/transcriptions")
def transcribe(file: UploadFile, model: str = Form(...), language: str = Form("auto")):
    if model != MODEL:
        raise HTTPException(400, "Unknown model")
    if language.lower() not in {"", "auto", "ru", "en", "russian", "english"}:
        raise HTTPException(400, "GigaAM v4 supports Russian and English")
    if not gate.acquire(timeout=90):
        raise HTTPException(429, "Busy", headers={"Retry-After": "2"})
    try:
        audio, transport = read_pcm(file.file)
        duration = len(audio) / RATE
        start = time.monotonic()
        result = app.state.asr.transcribe_longform(
            audio,
            vad=app.state.vad.speech_probs,
            word_timestamps=True,
            merge_gap=0.23,
            pad=0.1,
            fr_batch_size=8,
        )["e2e"]
        segments = timed_segments(result, duration)
        completed_audio[transport] += 1
        return {
            "model": MODEL,
            "duration": duration,
            "language": "",
            "text": " ".join(s["text"] for s in segments),
            "segments": segments,
            "metadata": {
                "engine": "gigaam",
                "transport": transport,
                "revision": REVISION,
                "vad": "gigaam",
                "inferenceMs": round(1000 * (time.monotonic() - start)),
            },
        }
    finally:
        gate.release()
