from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

import worker_server


def test_startup_loads_handlers_before_serving(monkeypatch):
    monkeypatch.setattr(worker_server, "JOB_REGISTRY", {})
    load = Mock(side_effect=lambda: worker_server.register_job("vad", object, Mock()))
    monkeypatch.setattr(worker_server, "_load_jobs", load)

    with TestClient(worker_server.app) as client:
        load.assert_called_once_with()
        assert client.get("/capabilities").json()["jobs"] == ["vad"]


def test_load_failure_aborts_startup(monkeypatch):
    load = Mock(side_effect=RuntimeError("missing model"))
    monkeypatch.setattr(worker_server, "_load_jobs", load)

    with pytest.raises(RuntimeError, match="missing model"):
        with TestClient(worker_server.app):
            pytest.fail("worker accepted requests without its models")
