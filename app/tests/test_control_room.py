"""GET /control-room/active access control (the feed query itself needs PostGIS)."""

from fastapi.testclient import TestClient

from app.core.config import settings
from app.main import app

client = TestClient(app)


def test_disabled_when_key_not_configured(monkeypatch):
    monkeypatch.setattr(settings, "CONTROL_ROOM_API_KEY", "")
    r = client.get("/control-room/active", headers={"Authorization": "Bearer anything"})
    assert r.status_code == 503


def test_rejects_missing_and_wrong_key(monkeypatch):
    monkeypatch.setattr(settings, "CONTROL_ROOM_API_KEY", "secret-key")
    assert client.get("/control-room/active").status_code == 401
    r = client.get("/control-room/active", headers={"Authorization": "Bearer nope"})
    assert r.status_code == 401
