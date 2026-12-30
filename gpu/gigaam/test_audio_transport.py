"""Run with unittest. Only the FLAC tests require the reference codec."""

import asyncio
import io
import os
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path

from audio_transport import ENV, FLAC, UploadDeadline, decode_file, formats


class TestTransport(unittest.TestCase):
    def setUp(self):
        self.samples = b"\x11\x03\xa7\x0f" * 16000
        output = io.BytesIO()
        with wave.open(output, "wb") as f:
            f.setparams((1, 2, 16000, 0, "NONE", "NONE"))
            f.writeframes(self.samples)
        self.wav = output.getvalue()

    def test_wave(self):
        self.assertEqual(decode_file(io.BytesIO(self.wav)), (self.samples, "wav"))
        with self.assertRaises(ValueError):
            decode_file(io.BytesIO(self.wav[:-2]))

    def test_lossless_and_invalid_streams(self):
        if "flac" not in formats:
            if os.environ.get("CI") == "true":
                self.fail("GPU CI requires flac and prlimit")
            self.skipTest("install flac and prlimit")
        with tempfile.TemporaryDirectory() as root:
            output = Path(root) / "sample.flac"
            subprocess.run(
                [FLAC, "-s", "-o", str(output), "-"],
                input=self.wav,
                check=True,
                env=ENV,
            )
            compressed = output.read_bytes()
        with tempfile.SpooledTemporaryFile() as f:
            f.write(compressed)
            f.seek(0)
            self.assertEqual(decode_file(f), (self.samples, "flac"))
        altered = bytearray(compressed)
        altered[30] ^= 1
        stereo = bytearray(compressed)
        stereo[20] |= 2
        for invalid in (
            compressed[:25],
            compressed[:-22],
            bytes(altered),
            bytes(stereo),
            compressed[:18] + bytes(8) + compressed[26:],
        ):
            with tempfile.TemporaryFile() as f, self.assertRaises(ValueError):
                f.write(invalid)
                f.seek(0)
                decode_file(f)


class TestTimeout(unittest.IsolatedAsyncioTestCase):
    async def test_stall(self):
        self.assertEqual(await self.simulate(True), 408)

    async def test_slow_inference(self):
        self.assertEqual(await self.simulate(False), 200)

    async def simulate(self, stall):
        responses = []

        async def app(scope, receive, send):
            message = await receive()
            if not stall:
                await asyncio.sleep(0.08)
            await send(
                {
                    "type": "http.response.start",
                    "status": 400 if message["type"] == "http.disconnect" else 200,
                }
            )

        async def receive():
            if stall:
                await asyncio.sleep(1)
            return {"type": "http.request", "more_body": False}

        async def send(message):
            responses.append(message)

        await UploadDeadline(app, 0.03)(
            {"type": "http", "method": "POST", "path": "/v1/audio/transcriptions"},
            receive,
            send,
        )
        return responses[0]["status"]

    async def test_chunked_limit_before_parsing(self):
        scope = {"type": "http", "method": "POST", "path": "/v1/audio/transcriptions"}
        responses = []

        async def app(scope, receive, send):
            while True:
                msg = await receive()
                if not msg.get("more_body"):
                    break
            await send({"type": "http.response.start", "status": 400 if msg["type"] == "http.disconnect" else 200})

        async def receive():
            return next(chunks)

        async def send(msg):
            responses.append(msg)

        handler = UploadDeadline(app, max_bytes=5)
        for last, status in [(b"34", 200), (b"345", 413)]:
            chunks = iter([{"type": "http.request", "body": b"012", "more_body": True},
                           {"type": "http.request", "body": last}])
            await handler(scope, receive, send)
            self.assertEqual(responses[-1]["status"], status)
            self.assertEqual(handler.active, 0)
