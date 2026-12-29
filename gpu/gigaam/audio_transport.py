"""Validated ASR transport for 16 kHz mono PCM16. FLAC is optional."""

import asyncio
import os
import shutil
import subprocess
import tempfile
import wave
from pathlib import Path

CODEC = Path("/opt/photon-flac")
MAX_FRAMES = 16000 * 3600
FLAC = str(CODEC / "flac") if (CODEC / "flac").is_file() else shutil.which("flac")
LIMIT = shutil.which("prlimit")
ENV = {"LD_LIBRARY_PATH": str(CODEC), "LC_ALL": "C"}


def available():
    if not FLAC or not LIMIT:
        return False
    try:
        return (
            subprocess.run(
                [FLAC, "--version"],
                env=ENV,
                timeout=3,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            ).returncode
            == 0
        )
    except (OSError, subprocess.SubprocessError):
        return False


formats = ["wav", "flac"] if available() else ["wav"]
completed_audio = {"wav": 0, "flac": 0}


def decode_file(source):
    prefix = source.read(42)
    source.seek(0)
    if prefix[:4] != b"fLaC":
        with wave.open(source, "rb") as wav:
            if (
                wav.getparams()[:3] != (1, 2, 16000)
                or not 0 < wav.getnframes() <= MAX_FRAMES
            ):
                raise ValueError
            pcm = wav.readframes(wav.getnframes())
            if len(pcm) != wav.getnframes() * 2:
                raise ValueError
            return pcm, "wav"
    if (
        "flac" not in formats
        or len(prefix) != 42
        or (prefix[4] & 127)
        or prefix[5:8] != b"\x00\x00\x22"
    ):
        raise ValueError
    fields = int.from_bytes(prefix[18:26], "big")
    count = fields & ((1 << 36) - 1)
    if (fields >> 44, (fields >> 41) & 7, (fields >> 36) & 31) != (16000, 0, 15):
        raise ValueError
    if not 0 < count <= MAX_FRAMES or not any(prefix[26:42]):
        raise ValueError
    # Decode only finite streams. The reference decoder also checks the STREAMINFO digest.
    expected = count * 2
    source.seek(0, os.SEEK_END)
    if source.tell() > MAX_FRAMES * 2 + 1048576:
        raise ValueError
    source.seek(0)
    with tempfile.TemporaryFile() as dst:
        try:
            subprocess.run(
                [
                    LIMIT,
                    f"--fsize={expected+1}",
                    "--cpu=12",
                    "--as=268435456",
                    "--",
                    FLAC,
                    "-s",
                    "-d",
                    "-c",
                    "--force-raw-format",
                    "--endian=little",
                    "--sign=signed",
                    "-",
                ],
                env=ENV,
                stdin=source,
                stdout=dst,
                stderr=subprocess.DEVNULL,
                timeout=16,
                check=True,
            )
        except (OSError, subprocess.SubprocessError):
            raise ValueError from None
        if dst.tell() != expected:
            raise ValueError
        dst.seek(0)
        return dst.read(expected), "flac"


class UploadDeadline:
    """Discard abandoned multipart uploads without timing out GPU inference."""

    def __init__(self, app, timeout=90, max_bytes=MAX_FRAMES * 2 + 2 * 1048576):
        self.app = app
        self.timeout = timeout
        self.max_bytes = max_bytes
        self.active = 0

    async def __call__(self, scope, receive, send):
        if (
            scope.get("type") != "http"
            or scope.get("method") != "POST"
            or scope.get("path") != "/v1/audio/transcriptions"
        ):
            return await self.app(scope, receive, send)
        # The two single-process adapters parse multipart before acquiring
        # their inference lock. Bound concurrent spool files and count the
        # entire body (including multipart overhead), even on chunked uploads.
        if self.active >= 2:
            await send({"type": "http.response.start", "status": 429, "headers": []})
            await send({"type": "http.response.body", "body": b""})
            return
        finished = False
        failure = None
        remaining = self.max_bytes

        async def read():
            nonlocal finished, failure, remaining
            if failure:
                return {"type": "http.disconnect"}
            if finished:
                return await receive()
            try:
                message = await asyncio.wait_for(receive(), self.timeout)
            except asyncio.TimeoutError:
                failure = 408
                return {"type": "http.disconnect"}
            remaining -= len(message.get("body", b""))
            if remaining < 0:
                failure = 413
                return {"type": "http.disconnect"}
            finished = not message.get("more_body", False)
            return message

        async def write(message):
            if failure and message["type"] == "http.response.start":
                message = {**message, "status": failure}
            await send(message)

        self.active += 1
        try:
            await self.app(scope, read, write)
        finally:
            self.active -= 1
