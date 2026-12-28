"""GEMINI_EXTRACT_MODELS overrides the extraction model list (read at import)."""

import importlib

import pytest

from app.services import extraction_service


@pytest.fixture(autouse=True)
def _restore(monkeypatch):
    yield
    monkeypatch.delenv("GEMINI_EXTRACT_MODELS", raising=False)
    importlib.reload(extraction_service)


def _reload(monkeypatch, value):
    if value is None:
        monkeypatch.delenv("GEMINI_EXTRACT_MODELS", raising=False)
    else:
        monkeypatch.setenv("GEMINI_EXTRACT_MODELS", value)
    return importlib.reload(extraction_service)._CANDIDATE_MODELS


def test_defaults_when_unset(monkeypatch):
    assert _reload(monkeypatch, None) == extraction_service._DEFAULT_MODELS


def test_blank_value_uses_defaults(monkeypatch):
    assert _reload(monkeypatch, " , ") == extraction_service._DEFAULT_MODELS


def test_override_keeps_order_and_trims(monkeypatch):
    assert _reload(monkeypatch, " model-b , model-a,model-c ") == ["model-b", "model-a", "model-c"]
