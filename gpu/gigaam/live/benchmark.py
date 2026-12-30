"""Paced replay through Omi relay and preview with no writes or phone connection."""

import asyncio
import json
import sys
import wave
import io
import time
from pathlib import Path
from dev_harness import (
    config,
    local_provider_relay as relay,
    local_live_tuning as tuning,
)
from dev_harness.local_provider_api import Settings
from backend.utils.local_live_preview import PreviewSegment

cfg = config.load_config(Path.cwd(), create_layout=False)
registry = Settings(cfg).registry

with wave.open(io.BytesIO(sys.stdin.buffer.read())) as wav:
    assert wav.getparams()[:3] == (1, 2, 16000)
    pcm = wav.readframes(wav.getnframes())


class Client:
    def __init__(self):
        self.pos = 0
        self.start = None
        self.eof = None
        self.end = None
        self.updates = []
        self.preview = PreviewSegment()
        self.applied = False
        self.jitter = 0

    async def receive(self):
        if self.start is None:
            self.start = time.monotonic()
        # Pace the last sample of each 100 ms block to its actual audio time.
        block = pcm[self.pos : self.pos + 3200]
        self.pos += len(block)
        when = self.start + self.pos / 32000
        await asyncio.sleep(max(0, when - time.monotonic()))
        self.jitter = max(self.jitter, time.monotonic() - when)
        if not block:
            self.eof = time.monotonic()
        return {"type": "websocket.receive", "bytes": block}

    async def send_text(self, raw):
        now = time.monotonic()
        frame = json.loads(raw)
        if frame.get("type") == "config":
            assert frame.get("diarization") is True
            self.preview.configure(frame)
        elif frame.get("type") == "live_tuning_status":
            self.applied = frame["status"] == "applied"
        elif frame.get("type") == "ready_to_stop":
            self.end = now
        elif self.start and "lines" in frame:
            update = self.preview.update(frame, self.pos / 32000)
            if update:
                self.updates.append(
                    (
                        round(now - self.start, 3),
                        [
                            (
                                s["text"],
                                s["speaker_id"],
                                s["is_draft"],
                                s["start"],
                                s["end"],
                            )
                            for s in update["segments"]
                        ],
                    )
                )


async def run(mode):
    name, buffer = mode.split(":")
    if name not in ("g", "w") or not 0.1 <= float(buffer) <= 5:
        raise ValueError("Use w:0.8 or g:0.8")
    suffix = ":10310/asr/omi" if name == "g" else ":8010/asr/omi"
    (p,) = [
        item
        for item in registry._load()["profiles"]
        if item["stage"] == "live" and item["settings"].get("url", "").endswith(suffix)
    ]
    key = registry.key(p)
    controls = tuning.Controls(cfg, registry)
    controls.state = lambda s, c: (
        1,
        dict(asr_coalesce_min_s=float(buffer), max_speakers=3, preview_mode="draft"),
    )
    c = Client()
    start = time.monotonic()
    await asyncio.wait_for(
        relay.relay_session(c, p, cfg, key=key, controls=controls),
        timeout=len(pcm) / 32000 + 55,
    )
    assert c.applied and c.end and c.updates and c.eof

    def first(pred):
        return next((t for t, ss in c.updates if any(pred(*s) for s in ss)), None)

    last = c.updates[-1][1]
    assert any(s >= 0 and not d for _, s, d, *_ in last)
    summary = dict(
        mode=mode,
        provider=c.preview.provider,
        secs=round(len(pcm) / 32000, 2),
        startup=round(c.start - start, 3),
        first=first(lambda text, *a: bool(text.strip())),
        commit=first(lambda t, s, d, *a: not d),
        label=first(lambda t, s, d, *a: s >= 0),
        flush=round(c.end - c.eof, 3),
        maxjitter=round(c.jitter, 3),
        updates=len(c.updates),
        speakers=[s for _, s, d, *_ in last if not d],
        words=sum(len(t.split()) for t, s, d, *_ in last if not d),
    )
    print(json.dumps(summary, ensure_ascii=False), flush=True)


async def main():
    for mode in sys.argv[1:]:
        await run(mode)
        await asyncio.sleep(0.35)


asyncio.run(main())
