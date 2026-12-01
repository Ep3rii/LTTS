"""Testes do modo celular na API: filtro local/remoto, Host, pareamento e áudio no PC.

O PC é simulado com client=("127.0.0.1", ...) em http; o celular com
client=("192.168.1.50", ...) em https no IP local da máquina.
"""

from __future__ import annotations

import io
import wave
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ltts import api, config, host_audio
from ltts import pairing as pairing_mod
from ltts.pairing import PairingManager

LAN_IP = "192.168.1.10"
PHONE = ("192.168.1.50", 50000)
PC = ("127.0.0.1", 50000)
PHONE_URL = f"https://{LAN_IP}:8443"


def _wav(seconds: float = 1.0) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\x00\x00" * int(16000 * seconds))
    return buf.getvalue()


class FakeTts:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, float]] = []

    def synthesize(self, text: str, voice_id: str = config.DEFAULT_VOICE_ID, speed: float = 1.0):
        self.calls.append((text, voice_id, speed))
        return _wav(1.25)


class FakeHostAudio:
    def __init__(self) -> None:
        self.played: list[bytes] = []
        self.stops = 0

    def play(self, wav: bytes, generation: int | None = None) -> float:
        self.played.append(wav)
        return host_audio.wav_duration(wav)

    def stop(self) -> None:
        self.stops += 1


@pytest.fixture
def static_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    d = tmp_path / "static"
    d.mkdir()
    (d / "index.html").write_text("<!doctype html><title>LTTS</title>", encoding="utf-8")
    (d / "pair.html").write_text("<!doctype html><title>Parear</title>", encoding="utf-8")
    (d / "app.js").write_text("console.log(1);", encoding="utf-8")
    monkeypatch.setattr(config, "STATIC_DIR", d)
    return d


@pytest.fixture
def cert_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    d = tmp_path / "certs"
    d.mkdir()
    monkeypatch.setattr(config, "CERT_DIR", d)
    return d


@pytest.fixture
def fake_tts(monkeypatch: pytest.MonkeyPatch) -> FakeTts:
    engine = FakeTts()
    monkeypatch.setattr(api, "get_tts_engine", lambda: engine)
    return engine


@pytest.fixture
def fake_audio(monkeypatch: pytest.MonkeyPatch) -> FakeHostAudio:
    fake = FakeHostAudio()
    monkeypatch.setattr(host_audio, "available", lambda: True)
    monkeypatch.setattr(host_audio, "play", fake.play)
    monkeypatch.setattr(host_audio, "stop", fake.stop)
    return fake


@pytest.fixture
def pm() -> PairingManager:
    return PairingManager()


@pytest.fixture
def lan_app(static_dir: Path, cert_dir: Path, pm: PairingManager, monkeypatch):
    monkeypatch.delenv("LTTS_LAN_PORT", raising=False)
    return api.create_app(
        allow_remote=False, lan=True, lan_hosts=[LAN_IP], hostname="Meu-PC", pairing=pm
    )


@pytest.fixture
def pc(lan_app) -> TestClient:
    return TestClient(lan_app, base_url="http://127.0.0.1:8000", client=PC, follow_redirects=False)


@pytest.fixture
def phone(lan_app) -> TestClient:
    return TestClient(lan_app, base_url=PHONE_URL, client=PHONE, follow_redirects=False)


def _pair_by_token(phone: TestClient, pm: PairingManager) -> None:
    r = phone.get("/pair", params={"token": pm.info()["token"]})
    assert r.status_code == 303


# --------------------------------------------------------------------------- local / remoto


def test_local_client_needs_no_pairing(pc: TestClient) -> None:
    assert pc.get("/api/config").status_code == 200
    assert pc.get("/").status_code == 200
    body = pc.get("/api/health").json()
    assert body["client_is_local"] is True
    assert body["lan"] is True
    assert body["paired"] is True
    assert isinstance(body["host_audio"], bool)


def test_local_ipv6_loopback_is_local(lan_app) -> None:
    c = TestClient(lan_app, base_url="http://[::1]:8000", client=("::1", 50000))
    assert c.get("/api/config").status_code == 200


def test_remote_without_lan_is_forbidden(static_dir: Path, pm: PairingManager) -> None:
    app = api.create_app(allow_remote=False, lan=False, pairing=pm)
    c = TestClient(app, base_url="http://127.0.0.1:8000", client=PHONE)
    for path in ("/api/health", "/", "/pair", "/static/app.js"):
        r = c.get(path)
        assert r.status_code == 403, path
    assert "start-lan" in c.get("/api/health").json()["detail"]
    # o PC continua funcionando como antes
    local = TestClient(app, base_url="http://127.0.0.1:8000", client=PC)
    body = local.get("/api/health").json()
    assert body["lan"] is False and body["paired"] is True and body["client_is_local"] is True


def test_lan_from_environment(
    static_dir: Path, pm: PairingManager, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LTTS_LAN", "1")
    app = api.create_app(allow_remote=False, lan_hosts=[LAN_IP], hostname="pc", pairing=pm)
    c = TestClient(app, base_url=PHONE_URL, client=PHONE)
    assert c.get("/api/health").json()["lan"] is True
    monkeypatch.setenv("LTTS_LAN", "0")
    app = api.create_app(allow_remote=False, pairing=pm)
    assert TestClient(app, base_url=PHONE_URL, client=PHONE).get("/api/health").status_code == 403


# --------------------------------------------------------------------------- sem sessão


def test_unpaired_phone_routes(phone: TestClient, text_image_bytes: bytes) -> None:
    r = phone.post("/api/ocr", files={"file": ("a.png", text_image_bytes, "image/png")})
    assert r.status_code == 401
    assert r.json() == {"detail": api.MSG_NOT_PAIRED}
    assert r.headers["cache-control"] == "no-store"
    assert phone.get("/api/config").status_code == 401
    assert phone.post("/api/tts", json={"text": "oi"}).status_code == 401

    r = phone.get("/")
    assert r.status_code == 303
    assert r.headers["location"] == "/pair"

    r = phone.get("/pair")
    assert r.status_code == 200
    assert "text/html" in r.headers["content-type"]
    assert "set-cookie" not in r.headers

    assert phone.get("/static/app.js").status_code == 200
    # /static/.. não escapa para rotas protegidas
    assert phone.get("/static/../api/config").status_code != 200

    r = phone.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["paired"] is False
    assert body["client_is_local"] is False
    assert body["lan"] is True


def test_pair_page_missing_does_not_crash(phone: TestClient, static_dir: Path) -> None:
    (static_dir / "pair.html").unlink()
    r = phone.get("/pair")
    assert r.status_code == 404
    assert "text/html" in r.headers["content-type"]


# --------------------------------------------------------------------------- pareamento


def test_pair_with_token_sets_secure_cookie(phone: TestClient, pm: PairingManager) -> None:
    r = phone.get("/pair", params={"token": pm.info()["token"]})
    assert r.status_code == 303
    assert r.headers["location"] == "/"
    cookie = r.headers["set-cookie"]
    assert cookie.startswith("ltts_session=")
    for flag in ("HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=604800"):
        assert flag in cookie
    assert r.headers["cache-control"] == "no-store"
    assert pm.info()["sessions"] == 1

    assert phone.get("/api/config").status_code == 200
    assert phone.get("/").status_code == 200
    assert phone.get("/api/health").json()["paired"] is True


def test_pair_with_bad_token_shows_page(phone: TestClient, pm: PairingManager) -> None:
    r = phone.get("/pair", params={"token": "errado"})
    assert r.status_code == 200
    assert "text/html" in r.headers["content-type"]
    assert "set-cookie" not in r.headers
    assert pm.info()["sessions"] == 0


def test_forged_cookie_rejected(phone: TestClient) -> None:
    phone.cookies.set("ltts_session", "inventado", domain=LAN_IP)
    assert phone.get("/api/config").status_code == 401


def test_pair_with_pin(phone: TestClient, pm: PairingManager) -> None:
    pin = pm.info()["pin"]
    wrong = f"{(int(pin) + 1) % 1_000_000:06d}"
    r = phone.post("/api/pair", json={"pin": wrong})
    assert r.status_code == 401
    assert "PIN" in r.json()["detail"]
    assert "set-cookie" not in r.headers

    r = phone.post("/api/pair", json={"pin": pin})
    assert r.status_code == 200
    assert r.json() == {"ok": True}
    cookie = r.headers["set-cookie"]
    assert "HttpOnly" in cookie and "Secure" in cookie and "SameSite=Strict" in cookie
    assert phone.get("/api/config").status_code == 200


def test_pin_rate_limit_429(phone: TestClient, pm: PairingManager) -> None:
    pin = pm.info()["pin"]
    wrong = f"{(int(pin) + 1) % 1_000_000:06d}"
    statuses = [phone.post("/api/pair", json={"pin": wrong}).status_code for _ in range(4)]
    assert statuses == [401] * 4
    r = phone.post("/api/pair", json={"pin": wrong})
    assert r.status_code == 429
    body = r.json()
    assert body["retry_after"] == 60
    assert isinstance(body["detail"], str) and "60" in body["detail"]
    assert r.headers["retry-after"] == "60"
    # bloqueado mesmo com o PIN certo
    r = phone.post("/api/pair", json={"pin": pin})
    assert r.status_code == 429
    assert 0 < r.json()["retry_after"] <= 60


def test_pair_invalid_body_422(phone: TestClient) -> None:
    assert phone.post("/api/pair", json={}).status_code == 422


def test_local_pair_via_http_has_no_cookie(pc: TestClient, pm: PairingManager) -> None:
    r = pc.get("/pair", params={"token": pm.info()["token"]})
    assert r.status_code == 303
    assert "set-cookie" not in r.headers
    r = pc.post("/api/pair", json={"pin": pm.info()["pin"]})
    assert r.status_code == 200
    assert "set-cookie" not in r.headers


# --------------------------------------------------------------------------- /api/pairing


def test_pairing_info_only_local(pc: TestClient, phone: TestClient, pm: PairingManager) -> None:
    assert phone.get("/api/pairing").status_code == 403
    _pair_by_token(phone, pm)
    r = phone.get("/api/pairing")  # nem pareado
    assert r.status_code == 403
    assert phone.post("/api/pairing/reset").status_code == 403

    r = pc.get("/api/pairing")
    assert r.status_code == 200
    body = r.json()
    info = pm.info()
    assert body["enabled"] is True
    assert body["lan_port"] == config.LAN_PORT
    assert body["ips"] == [LAN_IP]
    assert body["pin"] == info["pin"]
    assert body["sessions"] == 1
    assert body["cert_url"] == "/ltts-local.crt"
    (entry,) = body["urls"]
    assert entry["ip"] == LAN_IP
    assert entry["url"] == f"https://{LAN_IP}:{config.LAN_PORT}/pair?token={info['token']}"
    assert entry["qr_svg"].startswith("<svg")
    assert "<?xml" not in entry["qr_svg"]
    assert 'xmlns="http://www.w3.org/2000/svg"' in entry["qr_svg"]


def test_pairing_lan_port_from_env(pc: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LTTS_LAN_PORT", "9443")
    body = pc.get("/api/pairing").json()
    assert body["lan_port"] == 9443
    assert body["urls"][0]["url"].startswith(f"https://{LAN_IP}:9443/pair?token=")


def test_pairing_info_without_lan(static_dir: Path, pm: PairingManager) -> None:
    app = api.create_app(allow_remote=False, lan=False, pairing=pm)
    c = TestClient(app, base_url="http://127.0.0.1:8000", client=PC)
    body = c.get("/api/pairing").json()
    assert body["enabled"] is False
    assert body["urls"] == [] and body["ips"] == []
    assert body["pin"] is None


def test_reset_invalidates_old_cookie(pc: TestClient, phone: TestClient, pm: PairingManager):
    old = pm.info()
    _pair_by_token(phone, pm)
    assert phone.get("/api/config").status_code == 200
    r = pc.post("/api/pairing/reset")
    assert r.status_code == 200
    body = r.json()
    assert old["token"] not in body["urls"][0]["url"]
    assert body["sessions"] == 0
    assert phone.get("/api/config").status_code == 401
    assert phone.get("/pair", params={"token": old["token"]}).status_code == 200  # token velho


# --------------------------------------------------------------------------- Host / Origin


@pytest.mark.parametrize(
    "host",
    [f"{LAN_IP}:8443", LAN_IP, "meu-pc:8443", "meu-pc.local:8443", "localhost:8443"],
)
def test_lan_hosts_allowed(lan_app, host: str) -> None:
    c = TestClient(lan_app, base_url=f"https://{host}", client=PHONE)
    assert c.get("/api/health").status_code == 200


@pytest.mark.parametrize("host", ["evil.example:8443", "192.168.1.99:8443", "meu-pc.evil:8443"])
def test_foreign_host_rejected_in_lan(lan_app, host: str) -> None:
    c = TestClient(lan_app, base_url=f"https://{host}", client=PHONE)
    r = c.get("/api/health")
    assert r.status_code == 400
    assert "Host" in r.json()["detail"]
    pc = TestClient(lan_app, base_url=f"http://{host}", client=PC)
    assert pc.get("/api/health").status_code == 400


def test_cross_origin_rejected_in_lan(
    phone: TestClient, pm: PairingManager, fake_tts: FakeTts
) -> None:
    _pair_by_token(phone, pm)
    r = phone.post("/api/tts", json={"text": "oi"}, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    r = phone.post("/api/tts", json={"text": "oi"}, headers={"Origin": f"http://{LAN_IP}:8443"})
    assert r.status_code == 403  # esquema diferente
    r = phone.post("/api/pair", json={"pin": "000000"}, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    assert fake_tts.calls == []
    ok = phone.post("/api/tts", json={"text": "oi"}, headers={"Origin": PHONE_URL})
    assert ok.status_code == 200
    assert fake_tts.calls == [("oi", config.DEFAULT_VOICE_ID, 1.0)]


# --------------------------------------------------------------------------- áudio no PC


def test_host_audio_play_and_stop(
    phone: TestClient, pc: TestClient, pm: PairingManager, fake_tts: FakeTts, fake_audio
) -> None:
    payload = {"text": "Olá", "voice": "en_US-lessac-medium", "speed": 1.5}
    assert phone.post("/api/host-audio/play", json=payload).status_code == 401
    assert phone.post("/api/host-audio/stop").status_code == 401
    assert fake_audio.played == [] and fake_tts.calls == []

    _pair_by_token(phone, pm)
    r = phone.post("/api/host-audio/play", json=payload)
    assert r.status_code == 202
    assert r.json() == {"ok": True, "duration_s": 1.25}
    assert r.headers["cache-control"] == "no-store"
    assert fake_tts.calls == [("Olá", "en_US-lessac-medium", 1.5)]
    assert len(fake_audio.played) == 1

    r = phone.post("/api/host-audio/stop")
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert fake_audio.stops == 1

    assert pc.post("/api/host-audio/play", json={"text": "oi"}).status_code == 202
    assert pc.post("/api/host-audio/stop").status_code == 200
    assert phone.get("/api/health").json()["host_audio"] is True


def test_host_audio_stop_during_synthesis_wins(
    pc: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regressão: Parar durante "Gerando voz no computador…" não deixa o PC falar depois."""
    calls: list[object] = []

    class Ws:
        SND_FILENAME, SND_ASYNC, SND_NODEFAULT = 0x20000, 0x1, 0x2

        def PlaySound(self, sound: object, flags: int) -> None:  # noqa: N802
            calls.append(sound)

    class StopMidwayTts:
        def synthesize(self, text: str, voice_id: str = "", speed: float = 1.0) -> bytes:
            # O /stop chega (em outra thread, na vida real) enquanto a síntese roda.
            assert pc.post("/api/host-audio/stop").json() == {"ok": True}
            return _wav(1.0)

    ws = Ws()
    monkeypatch.setattr(host_audio, "_winsound", lambda: ws)
    monkeypatch.setattr(host_audio.sys, "platform", "win32")
    monkeypatch.setattr(host_audio, "_pending", [])
    monkeypatch.setattr(api, "get_tts_engine", lambda: StopMidwayTts())
    r = pc.post("/api/host-audio/play", json={"text": "texto longo"})
    assert r.status_code == 200
    assert r.json() == {"ok": False, "cancelled": True, "duration_s": 0}
    assert calls == [None]  # só o stop: nada tocou depois do Parar
    assert host_audio._pending == []


def test_host_audio_same_validation_as_tts(
    pc: TestClient, fake_tts: FakeTts, fake_audio, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert pc.post("/api/host-audio/play", json={"text": "   "}).status_code == 400
    assert pc.post("/api/host-audio/play", json={"text": "a", "voice": "xx"}).status_code == 404
    assert pc.post("/api/host-audio/play", json={}).status_code == 422
    monkeypatch.setattr(config, "MAX_TTS_CHARS", 3)
    assert pc.post("/api/host-audio/play", json={"text": "longo"}).status_code == 413
    assert fake_audio.played == []


def test_host_audio_unavailable_501(
    pc: TestClient, fake_tts: FakeTts, monkeypatch: pytest.MonkeyPatch
) -> None:
    called: list[bytes] = []
    monkeypatch.setattr(host_audio, "available", lambda: False)
    monkeypatch.setattr(host_audio, "play", lambda wav, **kw: called.append(wav) or 0.0)
    r = pc.post("/api/host-audio/play", json={"text": "oi"})
    assert r.status_code == 501
    assert "Windows" in r.json()["detail"]
    assert pc.post("/api/host-audio/stop").status_code == 501
    assert called == [] and fake_tts.calls == []
    assert pc.get("/api/health").json()["host_audio"] is False


def test_host_audio_play_failure_500(
    pc: TestClient, fake_tts: FakeTts, monkeypatch: pytest.MonkeyPatch
) -> None:
    def broken(wav: bytes, generation: int | None = None) -> float:
        raise RuntimeError("Failed to play sound")

    monkeypatch.setattr(host_audio, "available", lambda: True)
    monkeypatch.setattr(host_audio, "play", broken)
    r = pc.post("/api/host-audio/play", json={"text": "oi"})
    assert r.status_code == 500
    assert "computador" in r.json()["detail"]


# --------------------------------------------------------------------------- certificado


def test_certificate_download(phone: TestClient, cert_dir: Path) -> None:
    assert phone.get("/ltts-local.crt").status_code == 404  # ainda não gerado
    der = b"\x30\x82\x01\x00" + b"\x00" * 16
    (cert_dir / "ltts-local.crt").write_bytes(der)
    r = phone.get("/ltts-local.crt")  # público: sem pareamento
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/x-x509-ca-cert"
    assert r.content == der


def test_certificate_404_without_lan(static_dir: Path, cert_dir: Path, pm: PairingManager):
    (cert_dir / "ltts-local.crt").write_bytes(b"\x30\x00")
    app = api.create_app(allow_remote=False, lan=False, pairing=pm)
    c = TestClient(app, base_url="http://127.0.0.1:8000", client=PC)
    assert c.get("/ltts-local.crt").status_code == 404


# --------------------------------------------------------------------------- helpers


@pytest.mark.parametrize(
    ("ip", "expected"),
    [
        ("127.0.0.1", True),
        ("127.5.6.7", True),
        ("::1", True),
        ("::ffff:127.0.0.1", True),
        ("192.168.1.50", False),
        ("::ffff:192.168.0.1", False),
        ("testclient", False),
        ("", False),
        (None, False),
    ],
)
def test_is_loopback(ip, expected: bool) -> None:
    assert api.is_loopback(ip) is expected


def test_cookie_parser_tolerates_garbage() -> None:
    scope = {"headers": [(b"cookie", b"a; =x; foo=bar; ltts_session=abc; z")]}
    assert api._cookie(scope, "ltts_session") == "abc"
    assert api._cookie({"headers": []}, "ltts_session") is None


# --------------------------------------------------------------------------- regressões


def test_lan_with_allow_remote_still_filters_host(
    static_dir: Path, cert_dir: Path, pm: PairingManager
) -> None:
    """--lan --allow-remote: DNS rebinding (Host estranho no loopback) não lê o token/PIN."""
    app = api.create_app(True, lan=True, lan_hosts=[LAN_IP], hostname="pc", pairing=pm)
    evil = TestClient(app, base_url="http://evil.example:8000", client=PC)
    assert evil.get("/api/pairing").status_code == 400
    r = evil.post("/api/pairing/reset", headers={"Origin": "http://evil.example:8000"})
    assert r.status_code == 400
    ok = TestClient(app, base_url="http://127.0.0.1:8000", client=PC)
    assert ok.get("/api/pairing").status_code == 200
    phone = TestClient(app, base_url=PHONE_URL, client=PHONE)
    assert phone.get("/api/health").status_code == 200


def test_session_cookie_is_renewed_while_in_use(
    static_dir: Path, cert_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """O cookie é reenviado (novo Max-Age) quando a sessão é usada após ~1 dia."""
    now = [1000.0]
    pm = PairingManager(clock=lambda: now[0])
    monkeypatch.delenv("LTTS_LAN_PORT", raising=False)
    app = api.create_app(False, lan=True, lan_hosts=[LAN_IP], hostname="pc", pairing=pm)
    phone = TestClient(app, base_url=PHONE_URL, client=PHONE, follow_redirects=False)
    _pair_by_token(phone, pm)
    sid = phone.cookies.get(api.SESSION_COOKIE)
    assert sid
    assert "set-cookie" not in phone.get("/api/config").headers  # acabou de receber
    now[0] += pairing_mod.COOKIE_REFRESH_S + 1
    r = phone.get("/api/config")
    assert r.status_code == 200
    cookie = r.headers["set-cookie"]
    assert cookie.startswith(f"{api.SESSION_COOKIE}={sid};")
    assert "Max-Age=604800" in cookie and "HttpOnly" in cookie and "Secure" in cookie
    assert "set-cookie" not in phone.get("/api/config").headers  # só uma vez por dia
    # Sem sessão válida: nada de Set-Cookie.
    stranger = TestClient(app, base_url=PHONE_URL, client=("192.168.1.51", 1))
    stranger.cookies.set(api.SESSION_COOKIE, "inventado")
    r = stranger.get("/api/health")
    assert "set-cookie" not in r.headers
