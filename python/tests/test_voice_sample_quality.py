import io
from pathlib import Path
import sys
from unittest.mock import Mock

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import voice_sample_quality as quality


def test_optional_model(monkeypatch, tmp_path):
    monkeypatch.setattr(quality, "MODEL_PATH", tmp_path / "missing.onnx")
    assert quality.measure_sample_quality(b"anything") is None


def test_short_stereo_sample_and_invalid_audio(monkeypatch, tmp_path):
    model_file = tmp_path / "model.onnx"
    model_file.touch()
    monkeypatch.setattr(quality, "MODEL_PATH", model_file)
    model = Mock()
    model.run.return_value = [np.array([[3.0, 4.0, 2.0]])]
    monkeypatch.setattr(quality, "_session", lambda *_: model)
    audio = io.BytesIO()
    sf.write(audio, np.zeros((8000, 2)), 8000, format="WAV")
    result = quality.measure_sample_quality(audio.getvalue())
    assert result["modelSha256"] == quality.MODEL_SHA256
    assert result["windows"] == model.run.call_count > 0
    assert model.run.call_args.args[1]["input_1"].shape == (1, quality.WINDOW)
    assert round(result["speech"], 2) == 2.91
    assert round(result["background"], 2) == 3.93
    assert round(result["overall"], 2) == 2.01
    assert quality.measure_sample_quality(b"invalid") is None


def test_quality_endpoint_returns_scores_without_persisting_audio(monkeypatch):
    from fastapi.testclient import TestClient
    from worker_server import app

    score = {"model": "dnsmos-p835", "speech": 3.0, "background": 4.0, "overall": 3.5}
    measure = Mock(side_effect=[score, None])
    monkeypatch.setattr(quality, "measure_sample_quality", measure)
    client = TestClient(app)
    response = client.post("/voice-quality", content=b"sample")
    assert response.status_code == 200 and response.json() == score
    measure.assert_called_once_with(b"sample")
    assert client.post("/voice-quality", content=b"invalid").status_code == 422
    assert client.post("/voice-quality", content=bytes(16_000_001)).status_code == 413
    assert measure.call_count == 2
