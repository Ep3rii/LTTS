"""Testes de scripts/setup_models.py (sem rede: downloads mockados)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

from ltts import config

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "setup_models.py"
_spec = importlib.util.spec_from_file_location("setup_models", _SCRIPT)
setup_models = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(setup_models)


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    def boom(*args, **kwargs):
        raise AssertionError("acesso à rede nos testes")

    monkeypatch.setattr(setup_models.urllib.request, "urlopen", boom)


@pytest.fixture
def piper_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "PIPER_DIR", tmp_path)
    return tmp_path


# --------------------------------------------------------------------------- argumentos


def test_parse_args_defaults() -> None:
    args = setup_models.parse_args([])
    assert args.voices == "default"
    assert not args.skip_ocr and not args.skip_tts and not args.force


def test_parse_args_flags() -> None:
    args = setup_models.parse_args(["--voices", "all", "--skip-ocr", "--skip-tts", "--force"])
    assert args.voices == "all"
    assert args.skip_ocr and args.skip_tts and args.force


def test_resolve_voices() -> None:
    assert setup_models.resolve_voices("all") == list(config.VOICES)
    default = setup_models.resolve_voices("default")
    assert default and all(v.default for v in default)
    picked = setup_models.resolve_voices(
        "es_ES-davefx-medium, pt_BR-faber-medium,es_ES-davefx-medium"
    )
    assert [v.id for v in picked] == ["es_ES-davefx-medium", "pt_BR-faber-medium"]
    with pytest.raises(ValueError):
        setup_models.resolve_voices("xx_XX-nada-low")


def test_main_invalid_voice_returns_2() -> None:
    assert setup_models.main(["--skip-ocr", "--voices", "nao-existe"]) == 2


# --------------------------------------------------------------------------- downloads


def test_is_valid_file(tmp_path) -> None:
    f = tmp_path / "a.json"
    assert not setup_models.is_valid_file(f)
    f.write_bytes(b"")
    assert not setup_models.is_valid_file(f)
    f.write_text("{oops", encoding="utf-8")
    assert setup_models.is_valid_file(f)
    assert not setup_models.is_valid_file(f, json_file=True)
    f.write_text('{"ok": 1}', encoding="utf-8")
    assert setup_models.is_valid_file(f, json_file=True)


def test_download_skips_existing(tmp_path) -> None:
    dest = tmp_path / "v.onnx"
    dest.write_bytes(b"modelo")
    calls = []
    assert setup_models.download_file("http://x", dest, fetch=lambda *a: calls.append(a)) is False
    assert calls == []
    assert dest.read_bytes() == b"modelo"


def test_download_force_and_atomic_rename(tmp_path) -> None:
    dest = tmp_path / "v.onnx"
    dest.write_bytes(b"antigo")

    def fetch(url, part, timeout):
        assert part.name == "v.onnx.part"
        assert dest.read_bytes() == b"antigo"  # destino intacto durante o download
        part.write_bytes(b"novo")

    assert setup_models.download_file("http://x", dest, force=True, fetch=fetch) is True
    assert dest.read_bytes() == b"novo"
    assert not (tmp_path / "v.onnx.part").exists()


def test_download_redownloads_invalid_json(tmp_path) -> None:
    dest = tmp_path / "v.onnx.json"
    dest.write_text("não é json", encoding="utf-8")

    def fetch(url, part, timeout):
        part.write_text('{"audio": {"sample_rate": 22050}}', encoding="utf-8")

    assert setup_models.download_file("http://x", dest, json_file=True, fetch=fetch) is True
    assert json.loads(dest.read_text(encoding="utf-8"))["audio"]["sample_rate"] == 22050


def test_download_retries_then_fails(tmp_path) -> None:
    dest = tmp_path / "v.onnx"
    attempts = []
    sleeps = []

    def fetch(url, part, timeout):
        attempts.append(timeout)
        part.write_bytes(b"")  # vazio -> inválido

    with pytest.raises(setup_models.DownloadError):
        setup_models.download_file(
            "http://x", dest, fetch=fetch, retries=3, timeout=5, sleep=sleeps.append
        )
    assert attempts == [5, 5, 5]
    assert len(sleeps) == 2
    assert not dest.exists()
    assert not (tmp_path / "v.onnx.part").exists()


def test_download_retry_succeeds(tmp_path) -> None:
    dest = tmp_path / "v.onnx"
    state = {"n": 0}

    def fetch(url, part, timeout):
        state["n"] += 1
        if state["n"] == 1:
            raise OSError("conexão caiu")
        part.write_bytes(b"ok")

    assert setup_models.download_file("http://x", dest, fetch=fetch, sleep=lambda s: None)
    assert dest.read_bytes() == b"ok"


# --------------------------------------------------------------------------- setup_tts / main


def test_setup_tts_skips_existing_and_downloads_missing(piper_tmp) -> None:
    pt = config.VOICES_BY_ID["pt_BR-faber-medium"]
    en = config.VOICES_BY_ID["en_US-lessac-medium"]
    pt.onnx_path.write_bytes(b"onnx")
    pt.config_path.write_text("{}", encoding="utf-8")

    fetched: list[str] = []

    def fetch(url, part, timeout):
        fetched.append(url)
        part.write_text("{}" if url.endswith(".json") else "onnx", encoding="utf-8")

    def downloader(url, dest, **kw):
        return setup_models.download_file(url, dest, fetch=fetch, **kw)

    errors = setup_models.setup_tts([pt, en], downloader=downloader)
    assert errors == []
    assert sorted(fetched) == sorted([en.onnx_url, en.config_url])
    assert en.onnx_path.exists() and en.config_path.exists()

    fetched.clear()
    assert setup_models.setup_tts([pt, en], downloader=downloader, force=True) == []
    assert len(fetched) == 4


def test_setup_tts_reports_errors(piper_tmp) -> None:
    def downloader(url, dest, **kw):
        raise setup_models.DownloadError("sem internet")

    errors = setup_models.setup_tts([config.VOICES[0]], downloader=downloader)
    assert len(errors) == 1 and config.VOICES[0].id in errors[0]


def test_main_tts_only_failure_returns_1(piper_tmp, monkeypatch) -> None:
    def fake_setup_tts(voices, force=False):
        return ["Voz x: falhou"]

    monkeypatch.setattr(setup_models, "setup_tts", fake_setup_tts)
    assert setup_models.main(["--skip-ocr"]) == 1


def test_main_all_present_returns_0(piper_tmp, monkeypatch) -> None:
    for v in config.VOICES:
        v.onnx_path.write_bytes(b"onnx")
        v.config_path.write_text("{}", encoding="utf-8")
    verified = {}

    def fake_verify(*, check_ocr, voices):
        verified["ocr"] = check_ocr
        verified["voices"] = [v.id for v in voices]
        return []

    monkeypatch.setattr(setup_models, "verify_offline", fake_verify)
    assert setup_models.main(["--skip-ocr", "--voices", "all"]) == 0
    assert verified == {"ocr": False, "voices": [v.id for v in config.VOICES]}


def test_setup_ocr_skips_when_present(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(config, "EASYOCR_DIR", tmp_path)
    for name in setup_models.OCR_MODEL_FILES:
        (tmp_path / name).write_bytes(b"pth")

    def no_reader(**kw):
        raise AssertionError("não deveria instanciar o Reader")

    monkeypatch.setattr(setup_models, "_make_reader", no_reader)
    assert setup_models.setup_ocr() == []


# --------------------------------------------------------------------------- regressões


def test_is_valid_file_rejects_html(tmp_path) -> None:
    """Página de proxy/portal cativo salva como .onnx não conta como arquivo válido."""
    bad = tmp_path / "voz.onnx"
    bad.write_bytes(b"\n  <!DOCTYPE html><html><body>Login</body></html>")
    assert not setup_models.is_valid_file(bad)
    good = tmp_path / "ok.onnx"
    good.write_bytes(b"\x08\x07\x12\x04onnx")
    assert setup_models.is_valid_file(good)


def test_bad_voice_is_discarded_and_redownloaded(piper_tmp, monkeypatch, capsys) -> None:
    """Voz que não carrega offline é descartada; a próxima execução baixa de novo."""
    spec = config.VOICES_BY_ID["es_ES-davefx-medium"]
    spec.onnx_path.write_bytes(b"\x00corrompido")
    spec.config_path.write_text("{}", encoding="utf-8")

    class FakePiperVoice:
        @staticmethod
        def load(*args, **kwargs):
            raise RuntimeError("num_symbols")

    import sys
    import types

    monkeypatch.setitem(sys.modules, "piper", types.SimpleNamespace(PiperVoice=FakePiperVoice))
    assert setup_models.main(["--skip-ocr", "--voices", spec.id]) == 1
    out = capsys.readouterr().out
    assert f"Voz {spec.id}: AUSENTE" in out
    assert "instalada" not in out
    assert not spec.onnx_path.exists()
    assert (piper_tmp / (spec.onnx_path.name + ".bad")).exists()

    downloaded: list[str] = []

    def fake_download(url, dest, *, force=False, json_file=False):
        if setup_models.is_valid_file(dest, json_file=json_file) and not force:
            return False
        downloaded.append(dest.name)
        dest.write_text("{}" if json_file else "onnx-ok", encoding="utf-8")
        return True

    errors = setup_models.setup_tts([spec], downloader=fake_download)
    assert errors == []
    assert spec.onnx_path.name in downloaded


def test_bad_ocr_models_are_discarded(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(config, "EASYOCR_DIR", tmp_path)
    for name in setup_models.OCR_MODEL_FILES:
        (tmp_path / name).write_bytes(b"truncado")

    def broken_reader(**kw):
        raise RuntimeError("PytorchStreamReader failed reading zip archive")

    monkeypatch.setattr(setup_models, "_make_reader", broken_reader)
    errors = setup_models.verify_offline(check_ocr=True, voices=[])
    assert errors and "EasyOCR" in errors[0]
    assert not setup_models.ocr_models_present(tmp_path)
