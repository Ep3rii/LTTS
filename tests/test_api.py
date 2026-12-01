"""Testes da API FastAPI com engines falsos (sem modelos reais)."""

from __future__ import annotations

import base64
import io
import json
import struct

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from ltts import api, config, ocr
from ltts.errors import ModelsMissingError, VoiceNotFoundError


def _wav_bytes() -> bytes:
    """WAV mínimo válido (mono, 16 bits, 16 kHz, 2 amostras de silêncio)."""
    pcm = b"\x00\x00\x00\x00"
    header = b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVE"
    fmt = b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16)
    return header + fmt + b"data" + struct.pack("<I", len(pcm)) + pcm


class FakeOcr:
    def __init__(self, text: str = "Olá mundo") -> None:
        self.text = text
        self.calls = 0

    def read(self, img, min_confidence: float = 0.25) -> ocr.OcrResult:
        self.calls += 1
        line = ocr.OcrLine(text=self.text, confidence=0.9, box=[[0, 0], [1, 0], [1, 1], [0, 1]])
        return ocr.OcrResult(
            text=self.text,
            lines=[line],
            text_type=ocr.classify_text(self.text),
            elapsed_ms=1.0,
        )


class FakeTts:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, float]] = []

    def synthesize(self, text: str, voice_id: str = config.DEFAULT_VOICE_ID, speed: float = 1.0):
        if voice_id not in config.VOICES_BY_ID:
            raise VoiceNotFoundError(voice_id)
        self.calls.append((text, voice_id, speed))
        return _wav_bytes()


@pytest.fixture
def fake_ocr(monkeypatch: pytest.MonkeyPatch) -> FakeOcr:
    engine = FakeOcr()
    monkeypatch.setattr(api, "get_ocr_engine", lambda langs=None: engine)
    monkeypatch.setattr(api, "ocr_models_available", lambda: True)
    return engine


@pytest.fixture
def fake_tts(monkeypatch: pytest.MonkeyPatch) -> FakeTts:
    engine = FakeTts()
    monkeypatch.setattr(api, "get_tts_engine", lambda: engine)
    return engine


LOCAL_CLIENT = ("127.0.0.1", 50000)
"""O TestClient usa ("testclient", 50000) por padrão, que não é loopback (seria um cliente
remoto); os testes simulam o navegador do próprio PC."""


@pytest.fixture
def client() -> TestClient:
    app = api.create_app(allow_remote=False, lan=False)
    return TestClient(app, base_url="http://127.0.0.1:8000", client=LOCAL_CLIENT)


def _png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _image_pdf() -> bytes:
    """PDF de uma página só com imagem (sem texto embutido), gerado pelo Pillow."""
    img = Image.new("RGB", (400, 200), "white")
    buf = io.BytesIO()
    img.save(buf, format="PDF", resolution=100.0)
    return buf.getvalue()


def _ndjson(resp) -> list[dict]:
    return [json.loads(line) for line in resp.text.splitlines() if line.strip()]


# --------------------------------------------------------------------------- básicos


def test_health(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(api, "ocr_models_available", lambda: False)
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["ocr_models"] is False
    assert isinstance(body["voices_available"], list)
    assert body["version"]
    assert r.headers["cache-control"] == "no-store"


def test_config(client: TestClient) -> None:
    r = client.get("/api/config")
    assert r.status_code == 200
    body = r.json()
    codes = {lang["code"] for lang in body["ocr_languages"]}
    assert {"pt", "en"} <= codes
    assert body["default_ocr_languages"] == list(config.DEFAULT_OCR_LANGUAGES)
    assert body["default_voice"] == config.DEFAULT_VOICE_ID
    assert {v["id"] for v in body["voices"]} == set(config.VOICES_BY_ID)
    assert set(body["limits"]) == {
        "max_image_mb",
        "max_pdf_mb",
        "max_batch_files",
        "max_batch_mb",
        "max_tts_chars",
    }


def test_index_does_not_crash(client: TestClient) -> None:
    r = client.get("/")
    assert r.status_code in (200, 404)
    assert "text/html" in r.headers["content-type"]


@pytest.mark.parametrize(
    ("value", "expected"),
    [("true", True), ("1", True), ("on", True), ("false", False), ("0", False), ("", None)],
)
def test_parse_bool(value: str, expected: bool | None) -> None:
    assert api.parse_bool(value, None, "x") is expected  # type: ignore[arg-type]


def test_parse_bool_invalid() -> None:
    with pytest.raises(ValueError):
        api.parse_bool("talvez", False, "x")


# --------------------------------------------------------------------------- OCR / preview


def test_ocr_with_preview(client: TestClient, fake_ocr: FakeOcr, text_image_bytes: bytes) -> None:
    r = client.post(
        "/api/ocr",
        files={"file": ("foto.png", text_image_bytes, "image/png")},
        data={"languages": "pt,en", "preview": "true", "deskew": "on", "mode": "auto"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["text"] == "Olá mundo"
    assert body["text_type"] == "sentence"
    assert body["text_type_label"]
    assert body["preview"].startswith("data:image/png;base64,")
    png = base64.b64decode(body["preview"].split(",", 1)[1])
    assert png.startswith(b"\x89PNG")
    assert fake_ocr.calls == 1
    assert r.headers["cache-control"] == "no-store"


def test_ocr_without_preview(
    client: TestClient, fake_ocr: FakeOcr, text_image_bytes: bytes
) -> None:
    r = client.post("/api/ocr", files={"file": ("a.png", text_image_bytes, "image/png")})
    assert r.status_code == 200
    assert "preview" not in r.json()


def test_preview_returns_png(client: TestClient, text_image_bytes: bytes) -> None:
    r = client.post(
        "/api/preview",
        files={"file": ("a.png", text_image_bytes, "image/png")},
        data={"mode": "manual", "alpha": "1.5", "beta": "10", "binarize": "1", "threshold": ""},
    )
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "image/png"
    assert r.content.startswith(b"\x89PNG")


def test_invalid_image_400(client: TestClient, fake_ocr: FakeOcr) -> None:
    r = client.post("/api/ocr", files={"file": ("x.png", b"nao sou imagem", "image/png")})
    assert r.status_code == 400
    assert isinstance(r.json()["detail"], str)


def test_invalid_bool_400(client: TestClient, fake_ocr: FakeOcr, text_image_bytes: bytes) -> None:
    r = client.post(
        "/api/ocr",
        files={"file": ("a.png", text_image_bytes, "image/png")},
        data={"preview": "talvez"},
    )
    assert r.status_code == 400


def test_ocr_models_missing_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, text_image_bytes: bytes
) -> None:
    monkeypatch.setattr(api, "ocr_models_available", lambda: False)
    r = client.post("/api/ocr", files={"file": ("a.png", text_image_bytes, "image/png")})
    assert r.status_code == 503
    assert "OCR" in r.json()["detail"]


def test_engine_models_missing_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, text_image_bytes: bytes
) -> None:
    class Broken:
        def read(self, img, min_confidence: float = 0.25):
            raise ModelsMissingError("Modelos ausentes.")

    monkeypatch.setattr(api, "ocr_models_available", lambda: True)
    monkeypatch.setattr(api, "get_ocr_engine", lambda langs=None: Broken())
    r = client.post("/api/ocr", files={"file": ("a.png", text_image_bytes, "image/png")})
    assert r.status_code == 503
    assert r.json() == {"detail": "Modelos ausentes."}


def test_upload_too_large_413(
    client: TestClient, fake_ocr: FakeOcr, monkeypatch: pytest.MonkeyPatch, text_image_bytes: bytes
) -> None:
    monkeypatch.setattr(config, "MAX_IMAGE_BYTES", 100)
    r = client.post("/api/ocr", files={"file": ("a.png", text_image_bytes, "image/png")})
    assert r.status_code == 413
    assert "MB" in r.json()["detail"]


# --------------------------------------------------------------------------- TTS


def test_tts_returns_wav(client: TestClient, fake_tts: FakeTts) -> None:
    r = client.post("/api/tts", json={"text": "Olá", "voice": "en_US-lessac-medium", "speed": 1.5})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "audio/wav"
    assert r.content[:4] == b"RIFF" and r.content[8:12] == b"WAVE"
    assert fake_tts.calls == [("Olá", "en_US-lessac-medium", 1.5)]


def test_tts_default_voice(client: TestClient, fake_tts: FakeTts) -> None:
    r = client.post("/api/tts", json={"text": "Olá"})
    assert r.status_code == 200
    assert fake_tts.calls[0][1] == config.DEFAULT_VOICE_ID


def test_tts_unknown_voice_404(client: TestClient, fake_tts: FakeTts) -> None:
    r = client.post("/api/tts", json={"text": "Olá", "voice": "xx_XX-ninguem-low"})
    assert r.status_code == 404
    assert fake_tts.calls == []


def test_tts_empty_text_400(client: TestClient, fake_tts: FakeTts) -> None:
    r = client.post("/api/tts", json={"text": "   "})
    assert r.status_code == 400


def test_tts_too_long_413(
    client: TestClient, fake_tts: FakeTts, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(config, "MAX_TTS_CHARS", 5)
    r = client.post("/api/tts", json={"text": "texto longo demais"})
    assert r.status_code == 413


def test_tts_missing_body_422(client: TestClient, fake_tts: FakeTts) -> None:
    r = client.post("/api/tts", json={})
    assert r.status_code == 422
    assert isinstance(r.json()["detail"], str)


def test_tts_models_missing_503(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    class Broken:
        def synthesize(self, *a, **k):
            raise ModelsMissingError("Voz ausente.")

    monkeypatch.setattr(api, "get_tts_engine", lambda: Broken())
    r = client.post("/api/tts", json={"text": "Olá"})
    assert r.status_code == 503


# --------------------------------------------------------------------------- PDF


def test_pdf_ndjson_image_pdf(client: TestClient, fake_ocr: FakeOcr) -> None:
    r = client.post(
        "/api/pdf",
        files={"file": ("doc.pdf", _image_pdf(), "application/pdf")},
        data={"dpi": "100", "force_ocr": "false"},
    )
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("application/x-ndjson")
    assert r.headers["cache-control"] == "no-store"
    events = _ndjson(r)
    assert events[0] == {"type": "meta", "pages": 1}
    assert events[1]["type"] == "page"
    assert events[1]["number"] == 1 and events[1]["source"] == "ocr"
    assert events[1]["text"] == "Olá mundo"
    assert events[-1] == {"type": "done", "text": "Olá mundo"}
    assert fake_ocr.calls == 1


def test_pdf_invalid_400(client: TestClient, fake_ocr: FakeOcr) -> None:
    r = client.post("/api/pdf", files={"file": ("doc.pdf", b"%PDF-1.4 lixo", "application/pdf")})
    assert r.status_code == 400
    r = client.post("/api/pdf", files={"file": ("doc.pdf", b"nada a ver", "application/pdf")})
    assert r.status_code == 400


def test_pdf_force_ocr_without_models_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api, "ocr_models_available", lambda: False)
    r = client.post(
        "/api/pdf",
        files={"file": ("doc.pdf", _image_pdf(), "application/pdf")},
        data={"force_ocr": "1"},
    )
    assert r.status_code == 503


def test_pdf_lazy_models_missing_emits_error(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api, "ocr_models_available", lambda: False)
    r = client.post(
        "/api/pdf",
        files={"file": ("doc.pdf", _image_pdf(), "application/pdf")},
        data={"dpi": "100"},
    )
    assert r.status_code == 200
    events = _ndjson(r)
    assert events[0]["type"] == "meta"
    assert events[-1]["type"] == "error"
    assert "OCR" in events[-1]["message"]


def test_pdf_too_large_413(
    client: TestClient, fake_ocr: FakeOcr, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(config, "MAX_PDF_BYTES", 50)
    r = client.post("/api/pdf", files={"file": ("doc.pdf", _image_pdf(), "application/pdf")})
    assert r.status_code == 413


# --------------------------------------------------------------------------- lote


def test_batch_image_and_invalid(
    client: TestClient, fake_ocr: FakeOcr, text_image_bytes: bytes
) -> None:
    r = client.post(
        "/api/batch",
        files=[
            ("files", ("a.png", text_image_bytes, "image/png")),
            ("files", ("x.bin", b"\x00\x01lixo", "application/octet-stream")),
            ("files", ("doc.pdf", _image_pdf(), "application/pdf")),
        ],
        data={"dpi": "100"},
    )
    assert r.status_code == 200, r.text
    events = _ndjson(r)
    assert events[0] == {"type": "meta", "files": 3}
    assert events[1] == {
        "type": "item",
        "file": "a.png",
        "page": None,
        "text": "Olá mundo",
        "text_type": "sentence",
        "source": "ocr",
    }
    assert events[2]["type"] == "error" and events[2]["file"] == "x.bin"
    assert events[2]["message"]
    assert events[3]["type"] == "item" and events[3]["file"] == "doc.pdf"
    assert events[3]["page"] == 1 and events[3]["source"] == "ocr"
    assert events[-1] == {"type": "done"}


def test_batch_too_many_files_413(
    client: TestClient, fake_ocr: FakeOcr, monkeypatch: pytest.MonkeyPatch, text_image_bytes: bytes
) -> None:
    monkeypatch.setattr(config, "MAX_BATCH_FILES", 1)
    files = [("files", (f"{i}.png", text_image_bytes, "image/png")) for i in range(2)]
    r = client.post("/api/batch", files=files)
    assert r.status_code == 413


def test_batch_images_without_models_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, text_image_bytes: bytes
) -> None:
    monkeypatch.setattr(api, "ocr_models_available", lambda: False)
    r = client.post("/api/batch", files=[("files", ("a.png", text_image_bytes, "image/png"))])
    assert r.status_code == 503


# --------------------------------------------------------------------------- __main__


def test_main_refuses_remote_host() -> None:
    from ltts import __main__ as main_mod

    assert main_mod.main(["--host", "0.0.0.0", "--no-browser"]) == 2


# --------------------------------------------------------------------------- regressões


def test_batch_oversized_file_is_item_error(
    client: TestClient, fake_ocr: FakeOcr, monkeypatch: pytest.MonkeyPatch, text_image_bytes: bytes
) -> None:
    """Um arquivo acima do limite vira evento error só dele; o lote continua."""
    big = text_image_bytes + b"\x00" * 4096
    monkeypatch.setattr(config, "MAX_IMAGE_BYTES", len(text_image_bytes) + 10)
    r = client.post(
        "/api/batch",
        files=[
            ("files", ("ok1.png", text_image_bytes, "image/png")),
            ("files", ("grande.png", big, "image/png")),
            ("files", ("ok2.png", text_image_bytes, "image/png")),
        ],
    )
    assert r.status_code == 200, r.text
    events = _ndjson(r)
    assert [e["type"] for e in events] == ["meta", "item", "error", "item", "done"]
    assert events[2]["file"] == "grande.png"
    assert "grande demais" in events[2]["message"]
    assert fake_ocr.calls == 2


@pytest.mark.parametrize("value", ["inf", "-inf", "nan", "1e400"])
def test_pdf_non_finite_dpi_400(client: TestClient, fake_ocr: FakeOcr, value: str) -> None:
    r = client.post(
        "/api/pdf",
        files={"file": ("doc.pdf", _image_pdf(), "application/pdf")},
        data={"dpi": value},
    )
    assert r.status_code == 400
    assert "inválido" in r.json()["detail"]


def test_ocr_nan_min_confidence_400(
    client: TestClient, fake_ocr: FakeOcr, text_image_bytes: bytes
) -> None:
    r = client.post(
        "/api/ocr",
        files={"file": ("a.png", text_image_bytes, "image/png")},
        data={"min_confidence": "nan"},
    )
    assert r.status_code == 400
    assert "min_confidence" in r.json()["detail"]


def test_parse_float_rejects_non_finite() -> None:
    for value in ("inf", "nan", "1e400"):
        with pytest.raises(ValueError, match="inválido"):
            api.parse_float(value, 1.0, "campo")
    assert api.parse_float("0,5", 1.0, "campo") == 0.5


@pytest.mark.parametrize(
    "host", ["127.0.0.1:8000", "localhost:8000", "[::1]:8000", "127.0.0.1", "LOCALHOST:9"]
)
def test_local_hosts_allowed(host: str) -> None:
    c = TestClient(
        api.create_app(allow_remote=False, lan=False),
        base_url=f"http://{host}",
        client=LOCAL_CLIENT,
    )
    assert c.get("/api/health").status_code == 200


def test_foreign_host_rejected() -> None:
    """DNS rebinding: um domínio do atacante apontando para 127.0.0.1 é recusado."""
    c = TestClient(
        api.create_app(allow_remote=False, lan=False),
        base_url="http://evil.example:8000",
        client=LOCAL_CLIENT,
    )
    r = c.get("/api/health")
    assert r.status_code == 400
    assert "Host" in r.json()["detail"]
    remote = TestClient(
        api.create_app(allow_remote=True, lan=False),
        base_url="http://evil.example:8000",
        client=LOCAL_CLIENT,
    )
    assert remote.get("/api/health").status_code == 200


def test_cross_origin_post_rejected(
    client: TestClient, fake_ocr: FakeOcr, text_image_bytes: bytes
) -> None:
    """CSRF: POST multipart vindo de outro site (Origin diferente) é recusado com 403."""
    files = {"file": ("a.png", text_image_bytes, "image/png")}
    r = client.post("/api/ocr", files=files, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    assert fake_ocr.calls == 0
    r = client.post("/api/ocr", files=files, headers={"Origin": "null"})
    assert r.status_code == 403
    ok = client.post("/api/ocr", files=files, headers={"Origin": "http://127.0.0.1:8000"})
    assert ok.status_code == 200
    no_origin = client.post("/api/ocr", files=files)
    assert no_origin.status_code == 200


def test_body_limit_by_content_length(
    client: TestClient, fake_tts: FakeTts, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api, "MAX_JSON_BYTES", 50)
    r = client.post("/api/tts", json={"text": "x" * 200})
    assert r.status_code == 413
    assert "grande demais" in r.json()["detail"]
    assert r.headers["cache-control"] == "no-store"
    assert fake_tts.calls == []


def test_body_limit_chunked_upload(
    client: TestClient, fake_ocr: FakeOcr, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Sem Content-Length (envio em blocos), os bytes recebidos também são contados."""
    monkeypatch.setattr(api, "MULTIPART_OVERHEAD", 0)
    monkeypatch.setattr(config, "MAX_IMAGE_BYTES", 1000)

    def body():
        for _ in range(10):
            yield b"a" * 500

    r = client.post(
        "/api/ocr", content=body(), headers={"Content-Type": "multipart/form-data; boundary=x"}
    )
    assert r.status_code == 413
    assert fake_ocr.calls == 0


def test_body_limit_for_routes() -> None:
    assert api.body_limit_for("/api/ocr") > config.MAX_IMAGE_BYTES
    assert api.body_limit_for("/api/pdf") > config.MAX_PDF_BYTES
    assert api.body_limit_for("/api/batch") > api.body_limit_for("/api/pdf")
    assert api.body_limit_for("/api/tts") == api.MAX_JSON_BYTES


def test_main_health_check_ignores_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """Com HTTP_PROXY definido, o health check de loopback vai direto (sem proxy)."""
    import http.server
    import threading

    from ltts import __main__ as main_mod

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            self.send_response(200 if self.path == "/api/health" else 404)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    # Proxy inexistente: se fosse usado, a chamada falharia e o navegador não abriria.
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:9")
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    opened: list[str] = []
    monkeypatch.setattr(main_mod.webbrowser, "open", lambda url: opened.append(url))
    try:
        main_mod.open_browser_when_ready(port, "127.0.0.1", timeout=5)
    finally:
        server.shutdown()
        server.server_close()
    assert opened == [f"http://127.0.0.1:{port}/"]
