"""Local DNSMOS P.835 for enrollment audio. No network or archive inference."""
import hashlib
import io
import logging
import math
import os
from functools import lru_cache
from pathlib import Path

import numpy as np

MODEL_SHA256 = "269fbebdb513aa23cddfbb593542ecc540284a91849ac50516870e1ac78f6edd"
MODEL_PATH = Path(os.environ.get("MYCELIA_DNSMOS_MODEL", "~/.cache/mycelia/dnsmos/sig_bak_ovr.onnx")).expanduser()
RATE = 16_000
WINDOW = 144_160
logger = logging.getLogger(__name__)


@lru_cache(maxsize=1)
def _session(path: Path, modified_ns: int):
    import onnxruntime as ort

    if hashlib.sha256(path.read_bytes()).hexdigest() != MODEL_SHA256:
        raise ValueError("Unrecognized DNSMOS P.835 model")
    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


def measure_sample_quality(audio_data: bytes) -> dict | None:
    """Return file-level perceptual scores when the operator installed the model."""
    if not MODEL_PATH.is_file():
        return None
    try:
        import soundfile as sf
        from scipy.signal import resample_poly

        with sf.SoundFile(io.BytesIO(audio_data)) as source:
            rate = source.samplerate
            if source.channels > 8 or len(source) * source.channels > 24_000_000 or len(source) > 600 * rate:
                return None
            audio = source.read(dtype="float32", always_2d=True)
        audio = audio.mean(axis=1)
        if not audio.size or not np.isfinite(audio).all():
            return None
        if rate != RATE:
            divisor = math.gcd(rate, RATE)
            audio = resample_poly(audio, RATE // divisor, rate // divisor)
        while len(audio) < WINDOW:
            audio = np.tile(audio, 2)
        model = _session(MODEL_PATH, MODEL_PATH.stat().st_mtime_ns)
        # Microsoft's non-personalized DNSMOS P.835 framing and calibration.
        # Sample across long uploads to bound enrollment cost.
        hops = int(len(audio) // RATE - 9.01) + 1
        starts = np.linspace(0, hops - 1, min(hops, 120), dtype=int) * RATE
        predictions = []
        for start in starts:
            window = audio[None, start:start + WINDOW]
            sig, bak, overall = model.run(None, {"input_1": window})[0][0]
            predictions.append((
                np.polyval([-.08397278, 1.22083953, .0052439], sig),
                np.polyval([-.13166888, 1.60915514, -.39604546], bak),
                np.polyval([-.06766283, 1.11546468, .04602535], overall),
            ))
        scores = np.mean(predictions, axis=0)
        if not np.isfinite(scores).all():
            return None
        return {"model": "dnsmos-p835", "modelSha256": MODEL_SHA256, "windows": len(starts),
                **dict(zip(("speech", "background", "overall"), map(float, scores)))}
    except Exception as exc:
        # Quality is auxiliary. A decode/model failure must not discard the voice sample.
        logger.warning("Could not measure enrollment sample quality (%s)", type(exc).__name__)
        return None
