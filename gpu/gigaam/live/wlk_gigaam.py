"""Isolated CPU WhisperLiveKit process with the GigaAM v4 LocalAgreement backend."""

import io
import ipaddress
import math
import os
from pathlib import Path
from types import SimpleNamespace

import httpx

MODEL = "gigaam-v4-rnnt"


def settings(env):
    from whisperlivekit.shared_livekit import RemoteSettings

    host = ipaddress.IPv4Address(env["ASR_PRIVATE_IP"])
    if host not in ipaddress.ip_network("100.64.0.0/10"):
        raise ValueError("Expected a tailnet address")
    key = Path("/run/secrets/asr").read_text().strip()
    if len(key) < 32:
        raise ValueError("Missing ASR key")
    return RemoteSettings(
        f"http://{host}:8110/v1", key, MODEL, timeout=8, max_retries=0
    )


def load_model(self, *args, **kwargs):
    cfg = settings(os.environ)
    self.modelname = cfg.model
    self.sep = ""
    self.client = httpx.Client(
        base_url=cfg.base_url,
        headers={"Authorization": "Bearer " + cfg.api_key},
        trust_env=False,
        follow_redirects=False,
        timeout=cfg.timeout,
    )
    models = self.client.get("/models").raise_for_status().json()["data"]
    if [row["id"] for row in models] != [MODEL]:
        raise ValueError("Expected GigaAM v4")


def as_wlk_result(data, duration):
    # WLK reads timestamps from a flat word list. GigaAM groups them by segment.
    if data.get("model") != MODEL or not math.isclose(
        data["duration"], duration, abs_tol=0.001
    ):
        raise ValueError("Mismatched model or audio duration")
    words = []
    for segment in data["segments"]:
        if segment["text"].strip() and not segment["words"]:
            raise ValueError("Missing word timestamps")
        for word in segment["words"]:
            start, end = word["start"], word["end"]
            if (
                not 0
                <= segment["start"]
                <= start
                <= end
                <= segment["end"]
                <= duration + 0.001
            ):
                raise ValueError("Invalid word timestamp")
            # WLK concatenates confirmed tokens without a separator. Carry
            # whitespace on the token, including after a buffer trim.
            text = word["word"].strip()
            if not text:
                raise ValueError("Empty ASR word")
            words.append(SimpleNamespace(word=" " + text, start=start, end=end))
    if data["text"].strip() and not words:
        raise ValueError("Missing transcription words")
    # Upstream GigaAM VAD already suppressed silence.
    return SimpleNamespace(words=words, segments=[])


def transcribe(self, audio_data, prompt=None, *args, **kwargs):
    if self.transcribe_kargs.get("task", self.task) != "transcribe":
        raise ValueError("Only transcription is supported")
    import soundfile as sf

    wav = io.BytesIO()
    sf.write(wav, audio_data, samplerate=16000, format="WAV", subtype="PCM_16")
    response = self.client.post(
        "/audio/transcriptions",
        data={"model": MODEL, "language": self.original_language or "auto"},
        files={"file": ("audio.wav", wav.getvalue(), "audio/wav")},
    )
    return as_wlk_result(response.raise_for_status().json(), len(audio_data) / 16000)


def main():
    # The isolated image retains WLK's CPU guard, Sortformer and Omi preview.
    import omi_cpu_placement_guard as guard
    import whisperlivekit.shared_livekit as shared
    from whisperlivekit.local_agreement.backends import OpenaiApiASR

    token = Path("/run/secrets/wlk").read_text().strip()
    if len(token) < 32:
        raise ValueError("Missing WLK key")
    os.environ["WLK_API_TOKEN"] = token
    config = shared.config_message

    def identify(*args, **kwargs):
        message = config(*args, **kwargs)
        if message.get("diarization") is True:
            message["stt_provider"] = "whisperlivekit-gigaam-v4"
        return message

    shared.config_message = identify
    shared.remote_settings = settings
    OpenaiApiASR.load_model = load_model
    OpenaiApiASR.transcribe = transcribe

    # The Omi profile check probes a sibling of /asr/omi. Its relay probes
    # /health and needs explicit speaker capability and session state.
    from whisperlivekit import basic_server as server
    from fastapi.responses import JSONResponse

    async def health():
        engine = server.transcription_engine
        diarization = getattr(engine, "diarization_model", None) is not None
        active = server._asr_gate.active_sessions
        ready = False
        try:
            async with httpx.AsyncClient(timeout=0.35, trust_env=False) as client:
                url = settings(os.environ).base_url.removesuffix("/v1") + "/health"
                data = (await client.get(url)).raise_for_status().json()
                ready = data.get("ready") is True and data.get("model") == MODEL
        except (httpx.HTTPError, ValueError):
            pass
        return JSONResponse(
            {
                "ready": ready and diarization,
                "model": MODEL,
                "diarization": diarization,
                "active": bool(active),
                "busy": active >= server._asr_gate.capacity,
                "live_tuning": server.capabilities(server.config),
            },
            status_code=200 if ready and diarization else 503,
        )

    router = server.app.router
    router.routes = [route for route in router.routes if route.path != "/health"]
    for path in ("/health", "/asr/health"):
        server.app.add_api_route(path, health, methods=["GET"])
    return guard.main()


if __name__ == "__main__":
    raise SystemExit(main())
