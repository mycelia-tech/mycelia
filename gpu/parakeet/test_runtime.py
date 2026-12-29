"""Exercise the real IPC and HTTP guards without weights or a GPU."""

import asyncio
import multiprocessing as mp
import os
from pathlib import Path
import runpy
import sys
import time
import unittest
from unittest.mock import patch

from fastapi import HTTPException
import httpx


def stall(conn):
    # Hold the far end without consuming any bytes.
    time.sleep(30)


class GuardTests(unittest.TestCase):
    def setUp(self):
        here = Path(__file__).resolve().parent
        with patch.dict(os.environ, PHOTON_STT_KEY="x" * 32), patch.object(
            sys, "path", [str(here.parent / "gigaam"), *sys.path]
        ):
            self.server = runpy.run_path(str(here / "server.py"))

    def test_stalled_pcm_send_releases_worker(self):
        runtime = self.server["Runtime"]()
        ctx = mp.get_context("spawn")
        runtime.conn, other = ctx.Pipe()
        runtime.model = "test"
        runtime.child = ctx.Process(target=stall, args=(other,), daemon=True)
        runtime.child.start()
        other.close()
        start = time.monotonic()
        try:
            with self.assertRaises(HTTPException) as failure:
                runtime.run("test", bytes(4 * 1024 * 1024), timeout=0.15)
            self.assertEqual(failure.exception.status_code, 503)
            self.assertLess(time.monotonic() - start, 6)
            self.assertIsNone(runtime.child)
        finally:
            runtime.stop()

    def test_multipart_rejected_before_inference(self):
        app = self.server["app"]
        # Set small limits on the production middleware. Exercise both
        # Starlette's multipart parser and the authentication middleware.
        for layer in app.user_middleware:
            if layer.cls is self.server["UploadDeadline"]:
                layer.kwargs.update(max_bytes=1024, timeout=0.05)

        async def test():
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://test",
                headers={"Authorization": "Bearer " + self.server["KEY"]},
            ) as client:
                path = "/v1/audio/transcriptions"
                overflow = await client.post(path, files={"file": bytes(2048)})
                self.assertEqual(overflow.status_code, 413)

                async def stalled():
                    yield b'--test\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n\r\n'
                    await asyncio.sleep(1)
                    yield b"x"

                result = await client.post(
                    path,
                    headers={"Content-Type": "multipart/form-data; boundary=test"},
                    content=stalled(),
                )
                self.assertEqual(result.status_code, 408)
                self.assertFalse(self.server["gate"].locked())

        asyncio.run(test())
