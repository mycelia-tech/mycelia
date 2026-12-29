"""Check a running local service with a spoken WAV on stdin, without printing text."""

import io
import sys
import time
import wave
from pathlib import Path

import httpx

MODEL = "gigaam-v4-rnnt"
URL = "http://127.0.0.1:8110"


def silence():
    stream = io.BytesIO()
    with wave.open(stream, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(bytes(64000))
    return stream.getvalue()


def check():
    sample = sys.stdin.buffer.read()
    with wave.open(io.BytesIO(sample)) as wav:
        duration = wav.getnframes() / wav.getframerate()
    key = Path("/run/secrets/asr").read_text().strip()
    with httpx.Client(base_url=URL, trust_env=False, timeout=180) as client:
        assert client.get("/health").json()["ready"]
        assert client.get("/v1/models").status_code == 401
        path = "/v1/audio/transcriptions"
        assert client.post(path).status_code == 401
        client.headers["Authorization"] = "Bearer " + key
        assert [m["id"] for m in client.get("/v1/models").json()["data"]] == [MODEL]

        def request(audio, model=MODEL, language="auto"):
            return client.post(
                path,
                data={"model": model, "language": language},
                files={"file": ("audio.wav", audio, "audio/wav")},
            )

        quiet = silence()
        assert request(quiet, model="unknown").status_code == 400
        assert request(quiet, language="pt").status_code == 400
        assert request(quiet[:-2]).status_code == 400
        result = request(quiet).raise_for_status().json()
        assert result["text"] == "" and result["segments"] == []
        start = time.monotonic()
        result = request(sample).raise_for_status().json()
        elapsed = time.monotonic() - start
        assert result["model"] == MODEL and result["text"].strip()
        assert abs(result["duration"] - duration) < 0.001
        words = 0
        previous = 0
        for segment in result["segments"]:
            assert previous <= segment["start"] < segment["end"] <= duration
            previous = segment["start"]
            for word in segment["words"]:
                assert (
                    segment["start"] <= word["start"] <= word["end"] <= segment["end"]
                )
                assert word["word"].strip()
                words += 1
        assert words > 0
        print(
            f"PASS {duration:.2f}s of audio, {words} timed words, {elapsed:.3f}s elapsed"
        )


if __name__ == "__main__":
    check()
