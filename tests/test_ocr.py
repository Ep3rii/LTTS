"""Testes de ltts.ocr (unitários sem modelos + leitura real com @pytest.mark.models)."""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

from ltts import config, ocr
from ltts.errors import InvalidImageError, ModelsMissingError
from ltts.ocr import (
    TEXT_TYPE_LABELS,
    OcrEngine,
    OcrLine,
    OcrResult,
    classify_text,
    group_lines,
    models_available,
    normalize_languages,
)
from ltts.preprocess import preprocess


def _box(x0: float, y0: float, x1: float, y1: float) -> list[list[float]]:
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


# ----------------------------------------------------------------- classify_text


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("", "empty"),
        ("   \n\t ", "empty"),
        ("Olá", "word"),
        ("  Olá \n", "word"),
        ("Olá mundo", "sentence"),
        ("um dois três quatro cinco seis sete oito nove dez", "sentence"),
        ("um dois três quatro cinco seis sete oito nove dez onze", "paragraph"),
        ("Olá mundo\nLeitura de texto", "paragraph"),
        ("Olá mundo\n\n", "sentence"),
    ],
)
def test_classify_text(text: str, expected: str) -> None:
    assert classify_text(text) == expected
    assert expected in TEXT_TYPE_LABELS


# ----------------------------------------------------------------- normalize_languages


def test_normalize_languages() -> None:
    assert normalize_languages("pt,en") == ("en", "pt")
    assert normalize_languages(" PT ; es ,xx") == ("es", "pt")
    assert normalize_languages(["fr", "de", "fr"]) == ("de", "fr")
    assert normalize_languages(None) == config.DEFAULT_OCR_LANGUAGES
    assert normalize_languages("") == config.DEFAULT_OCR_LANGUAGES
    assert normalize_languages(["zz"]) == config.DEFAULT_OCR_LANGUAGES


# ----------------------------------------------------------------- group_lines


def test_group_lines_orders_and_joins() -> None:
    detections = [
        (_box(200, 12, 300, 42), "mundo", 0.9),
        (_box(10, 80, 120, 110), "Leitura", 0.8),
        (_box(10, 10, 150, 40), "Olá", 0.95),
        (_box(140, 82, 180, 108), "de", 0.7),
        (_box(200, 79, 300, 111), "texto", 0.85),
        (_box(400, 200, 500, 230), "ruído", 0.1),  # abaixo do limiar
        (_box(0, 0, 10, 10), "   ", 0.99),  # texto vazio
    ]
    lines = group_lines(detections, min_confidence=0.25)
    assert [ln.text for ln in lines] == ["Olá mundo", "Leitura de texto"]
    assert all(isinstance(ln, OcrLine) for ln in lines)
    assert lines[0].box == [[10.0, 10.0], [300.0, 10.0], [300.0, 42.0], [10.0, 42.0]]
    assert lines[0].confidence == pytest.approx((0.95 + 0.9) / 2, abs=1e-3)
    assert all(0.0 <= ln.confidence <= 1.0 for ln in lines)


def test_group_lines_small_overlap_is_new_line() -> None:
    detections = [
        (_box(0, 0, 50, 20), "a", 0.9),
        (_box(60, 15, 110, 35), "b", 0.9),  # sobreposição de 5px (< 50% de 20)
    ]
    assert [ln.text for ln in group_lines(detections, 0.0)] == ["a", "b"]


def test_group_lines_tilted_words_same_line() -> None:
    detections = [
        (_box(0, 0, 50, 20), "um", 0.9),
        (_box(60, 6, 110, 26), "dois", 0.9),  # sobreposição de 14px (>= 50%)
        (_box(120, 11, 170, 31), "três", 0.9),
    ]
    assert [ln.text for ln in group_lines(detections, 0.0)] == ["um dois três"]


def test_group_lines_numpy_boxes_and_empty() -> None:
    assert group_lines([], 0.25) == []
    det = [(np.array(_box(0, 0, 10, 10), dtype=np.int32), "x", np.float64(0.5))]
    lines = group_lines(det, 0.25)
    assert lines[0].text == "x"
    assert isinstance(lines[0].box[0][0], float)


def test_ocr_result_to_dict() -> None:
    res = OcrResult(
        text="Olá", lines=[OcrLine("Olá", 0.9, _box(0, 0, 1, 1))], text_type="word", elapsed_ms=3
    )
    d = res.to_dict()
    assert d["text"] == "Olá" and d["text_type"] == "word"
    assert d["text_type_label"] == "Palavra única"
    assert d["lines"][0] == {"text": "Olá", "confidence": 0.9, "box": _box(0, 0, 1, 1)}
    assert d["elapsed_ms"] == 3


# ----------------------------------------------------------------- engine sem modelos


def test_models_available_false_for_empty_dir(tmp_path: Path) -> None:
    assert models_available(tmp_path) is False
    (tmp_path / "craft_mlt_25k.pth").write_bytes(b"x")
    (tmp_path / "latin_g2.pth").write_bytes(b"x")
    assert models_available(tmp_path) is True


def test_engine_missing_models_raises(tmp_path: Path) -> None:
    engine = OcrEngine(["pt"], model_dir=tmp_path)
    img = np.full((50, 50, 3), 255, dtype=np.uint8)
    with pytest.raises(ModelsMissingError) as info:
        engine.read(img)
    assert "setup_models.py" in str(info.value)
    assert "easyocr" not in sys.modules or engine.loaded is False


def test_engine_rejects_invalid_image(tmp_path: Path) -> None:
    engine = OcrEngine(model_dir=tmp_path)
    with pytest.raises(InvalidImageError):
        engine.read(np.zeros((0, 0), dtype=np.uint8))


def test_engine_with_fake_reader(tmp_path: Path) -> None:
    engine = OcrEngine(["pt", "en"], model_dir=tmp_path)

    class FakeReader:
        def readtext(self, img, detail, paragraph):
            assert detail == 1 and paragraph is False
            assert img.dtype == np.uint8
            return [(_box(60, 0, 100, 20), "mundo", 0.9), (_box(0, 0, 50, 20), "Olá", 0.8)]

    engine._reader = FakeReader()
    res = engine.read(np.full((30, 120), 255, dtype=np.uint8))
    assert res.text == "Olá mundo"
    assert res.text_type == "sentence"
    assert res.elapsed_ms >= 0


def test_get_engine_cache() -> None:
    a = ocr.get_engine("pt,en")
    b = ocr.get_engine(["en", "pt"])
    assert a is b
    assert ocr.get_engine("es") is not a
    assert ocr.get_engine("es").languages == ("es",)


# ----------------------------------------------------------------- modelos reais


@pytest.mark.models
def test_read_real_image(require_ocr_models: None, text_image_bgr: np.ndarray) -> None:
    engine = ocr.get_engine(("pt", "en"))
    res = engine.read(preprocess(text_image_bgr))
    assert "mundo" in res.text.lower()
    assert res.lines
    assert res.text_type in TEXT_TYPE_LABELS


# ----------------------------------------------------------------- regressões


def _fake_easyocr(monkeypatch: pytest.MonkeyPatch) -> list[dict]:
    import types

    calls: list[dict] = []

    class Reader:
        def __init__(self, lang_list, **kwargs):
            calls.append({"lang_list": lang_list, **kwargs})

        def readtext(self, img, detail, paragraph):
            return []

    monkeypatch.setitem(sys.modules, "easyocr", types.SimpleNamespace(Reader=Reader))
    return calls


@pytest.mark.parametrize("langs", [["en"], ["pt"], ["en", "pt"], ["de", "fr"]])
def test_engine_always_uses_latin_g2(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, langs: list[str]
) -> None:
    """Só 'en' faria o EasyOCR pedir english_g2.pth (não baixado): fixa latin_g2."""
    for name in ocr.REQUIRED_MODEL_FILES:
        (tmp_path / name).write_bytes(b"x")
    calls = _fake_easyocr(monkeypatch)
    OcrEngine(langs, model_dir=tmp_path).load()
    assert calls[0]["recog_network"] == "latin_g2"
    assert calls[0]["download_enabled"] is False
    assert calls[0]["gpu"] is False


def test_get_engine_cache_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ocr, "_engines", type(ocr._engines)())
    for combo in ["pt", "en", "es", "de", "fr", "it", "pt,en"]:
        ocr.get_engine(combo)
    assert len(ocr._engines) <= ocr.MAX_CACHED_ENGINES
    last = ocr.get_engine("pt,en")
    assert ocr.get_engine("en,pt") is last  # o mais recente continua em cache


@pytest.mark.models
def test_read_real_image_english_only(require_ocr_models: None, text_image_bgr: np.ndarray) -> None:
    """Regressão: languages='en' só funcionava se english_g2.pth existisse."""
    engine = OcrEngine(["en"])
    res = engine.read(preprocess(text_image_bgr))
    assert "mundo" in res.text.lower() or "leitura" in res.text.lower()
