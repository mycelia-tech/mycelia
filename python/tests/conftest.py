"""Keep test ingestion separate from a running desktop importer."""

import pytest


@pytest.fixture(autouse=True)
def isolated_ingestion_lock(tmp_path, monkeypatch):
    # The production lock rejects symlink ancestors, including /var on macOS.
    monkeypatch.setenv("MYCELIA_INGESTION_LOCK_DIR", str(tmp_path.resolve() / "ingestion"))
