"""Testes de ltts.preprocess (sem modelos)."""

from __future__ import annotations

import io

import cv2
import numpy as np
import pytest
from PIL import Image

from ltts.errors import InvalidImageError
from ltts.preprocess import (
    PreprocessOptions,
    decode_image,
    encode_png,
    ensure_bgr,
    estimate_skew_angle,
    options_from_form,
    preprocess,
)
from tests.conftest import render_text_image


def _png(img: Image.Image, fmt: str = "PNG", **kwargs) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format=fmt, **kwargs)
    return buf.getvalue()


# ----------------------------------------------------------------- decode_image


def test_decode_rgb_png(text_image_bytes: bytes) -> None:
    img = decode_image(text_image_bytes)
    assert img.dtype == np.uint8
    assert img.ndim == 3 and img.shape[2] == 3
    assert img.shape[:2] == (220, 900)


def test_decode_rgba_transparent_becomes_white() -> None:
    rgba = Image.new("RGBA", (20, 10), (0, 0, 0, 0))
    rgba.putpixel((5, 5), (255, 0, 0, 255))
    img = decode_image(_png(rgba))
    assert img.shape == (10, 20, 3)
    assert tuple(img[0, 0]) == (255, 255, 255)
    assert tuple(img[5, 5]) == (0, 0, 255)  # vermelho em BGR


def test_decode_la_and_palette_transparency() -> None:
    la = Image.new("LA", (8, 8), (0, 0))
    assert tuple(decode_image(_png(la))[0, 0]) == (255, 255, 255)

    pal = Image.new("P", (8, 8), 0)
    pal.putpalette([0, 0, 0, 10, 20, 30] + [0] * (256 * 3 - 6))
    pal.putpixel((1, 1), 1)
    data = _png(pal, transparency=0)
    img = decode_image(data)
    assert tuple(img[0, 0]) == (255, 255, 255)
    assert tuple(img[1, 1]) == (30, 20, 10)

    gif = decode_image(_png(pal, fmt="GIF", transparency=0))
    assert tuple(gif[0, 0]) == (255, 255, 255)


def test_decode_gray_modes() -> None:
    gray = Image.new("L", (10, 6), 100)
    img = decode_image(_png(gray))
    assert img.shape == (6, 10, 3)
    assert tuple(img[0, 0]) == (100, 100, 100)

    arr16 = np.full((6, 10), 65535, dtype=np.uint16)
    arr16[0, 0] = 0
    img16 = decode_image(_png(Image.fromarray(arr16)))
    assert img16.dtype == np.uint8 and img16.shape == (6, 10, 3)
    assert img16[1, 1, 0] == 255 and img16[0, 0, 0] == 0

    bw = Image.new("1", (4, 4), 1)
    assert tuple(decode_image(_png(bw))[0, 0]) == (255, 255, 255)


def test_decode_cmyk_jpeg() -> None:
    cmyk = Image.new("CMYK", (16, 16), (0, 0, 0, 0))
    img = decode_image(_png(cmyk, fmt="JPEG"))
    assert img.shape == (16, 16, 3)
    assert img.mean() > 240


def test_decode_exif_orientation() -> None:
    base = Image.new("RGB", (40, 20), "white")
    exif = Image.Exif()
    exif[0x0112] = 6  # girar 90° na exibição
    data = _png(base, fmt="JPEG", exif=exif.tobytes())
    img = decode_image(data)
    assert img.shape[:2] == (40, 20)


@pytest.mark.parametrize("data", [b"", b"nao e uma imagem", b"\x89PNG\r\n\x1a\nlixo"])
def test_decode_invalid(data: bytes) -> None:
    with pytest.raises(InvalidImageError):
        decode_image(data)


# ----------------------------------------------------------------- ensure_bgr


def test_ensure_bgr_variants() -> None:
    gray = np.full((5, 7), 80, dtype=np.uint8)
    out = ensure_bgr(gray)
    assert out.shape == (5, 7, 3) and out.dtype == np.uint8

    single = gray[:, :, None]
    assert ensure_bgr(single).shape == (5, 7, 3)

    bgra = np.zeros((5, 7, 4), dtype=np.uint8)  # preto totalmente transparente
    bgra[0, 0] = (10, 20, 30, 255)
    out = ensure_bgr(bgra)
    assert out.shape == (5, 7, 3)
    assert tuple(out[1, 1]) == (255, 255, 255)
    assert tuple(out[0, 0]) == (10, 20, 30)

    bgr = np.zeros((5, 7, 3), dtype=np.uint8)
    assert np.array_equal(ensure_bgr(bgr), bgr)

    with pytest.raises(InvalidImageError):
        ensure_bgr(np.zeros((0, 0), dtype=np.uint8))


# ----------------------------------------------------------------- preprocess


@pytest.mark.parametrize(
    "opts",
    [
        PreprocessOptions(),
        PreprocessOptions(mode="none"),
        PreprocessOptions(mode="manual", alpha=1.5, beta=10),
        PreprocessOptions(mode="manual", binarize=True),
        PreprocessOptions(mode="manual", binarize=True, threshold=128, deskew=False),
    ],
)
def test_preprocess_does_not_mutate_and_returns_uint8(
    text_image_bgr: np.ndarray, opts: PreprocessOptions
) -> None:
    original = text_image_bgr.copy()
    out = preprocess(text_image_bgr, opts)
    assert np.array_equal(text_image_bgr, original)
    assert out.dtype == np.uint8
    assert out.ndim in (2, 3)
    assert out is not text_image_bgr


def test_preprocess_none_keeps_color(text_image_bgr: np.ndarray) -> None:
    out = preprocess(text_image_bgr, PreprocessOptions(mode="none"))
    assert out.shape == text_image_bgr.shape


def test_preprocess_auto_is_gray(text_image_bgr: np.ndarray) -> None:
    assert preprocess(text_image_bgr).ndim == 2


def test_preprocess_binarize_only_two_values(text_image_bgr: np.ndarray) -> None:
    out = preprocess(text_image_bgr, PreprocessOptions(mode="manual", binarize=True))
    assert set(np.unique(out).tolist()) <= {0, 255}


def test_preprocess_resizes_max_side() -> None:
    big = np.full((300, 1200, 3), 255, dtype=np.uint8)
    out = preprocess(big, PreprocessOptions(mode="none", max_side=600))
    assert out.shape[:2] == (150, 600)


def test_preprocess_accepts_bgra(text_image_bgr: np.ndarray) -> None:
    bgra = cv2.cvtColor(text_image_bgr, cv2.COLOR_BGR2BGRA)
    assert preprocess(bgra).dtype == np.uint8


def test_deskew_straightens_rotated_text() -> None:
    text = "Olá mundo, leitura de texto\nSegunda linha de exemplo\nTerceira linha aqui"
    img = render_text_image(text, size=(1000, 320), font_size=40)
    rotated = img.rotate(10, expand=True, fillcolor="white", resample=Image.BICUBIC)
    bgr = np.ascontiguousarray(np.array(rotated)[:, :, ::-1])

    measured = estimate_skew_angle(bgr)
    assert 7.0 <= abs(measured) <= 13.0

    out = preprocess(bgr, PreprocessOptions(mode="auto"))
    assert abs(estimate_skew_angle(out)) < 1.5

    out_manual = preprocess(bgr, PreprocessOptions(mode="manual", deskew=True))
    assert abs(estimate_skew_angle(out_manual)) < 1.5


def test_deskew_keeps_straight_text(text_image_bgr: np.ndarray) -> None:
    out = preprocess(text_image_bgr, PreprocessOptions(mode="auto", max_side=4000))
    assert out.shape == text_image_bgr.shape[:2]  # sem rotação, sem mudança de tamanho


def test_deskew_blank_image() -> None:
    blank = np.full((100, 200, 3), 255, dtype=np.uint8)
    assert estimate_skew_angle(blank) == 0.0
    assert preprocess(blank).shape == (100, 200)


# ----------------------------------------------------------------- encode / form


def test_encode_png_roundtrip(text_image_bgr: np.ndarray) -> None:
    data = encode_png(preprocess(text_image_bgr))
    assert data.startswith(b"\x89PNG")
    assert decode_image(data).shape[:2] == text_image_bgr.shape[:2]


def test_options_from_form() -> None:
    opts = options_from_form("manual", "5", "-500", "", "true", "false")
    assert opts.mode == "manual"
    assert opts.alpha == 3.0 and opts.beta == -100
    assert opts.threshold is None
    assert opts.binarize is True and opts.deskew is False

    opts = options_from_form("", "", "", "300", None, None)
    assert opts.mode == "auto" and opts.alpha == 1.2 and opts.beta == 0
    assert opts.threshold == 255 and opts.binarize is False and opts.deskew is True

    assert options_from_form(None, "1,5", None, "-3", "on", "0").alpha == 1.5
    assert options_from_form(None, None, None, "-3", None, None).threshold == 0

    with pytest.raises(ValueError):
        options_from_form("magico", None, None, None, None, None)
    with pytest.raises(ValueError):
        options_from_form("auto", "abc", None, None, None, None)


# ----------------------------------------------------------------- regressões


def test_preprocess_keeps_tall_image() -> None:
    """Imagem alta (print/recibo) não é encolhida até o texto ficar ilegível."""
    tall = np.full((7000, 1080, 3), 255, dtype=np.uint8)
    out = preprocess(tall, PreprocessOptions(mode="none"))
    assert out.shape[:2] == (7000, 1080)


def test_preprocess_limits_by_area() -> None:
    from ltts.preprocess import MAX_WORK_PIXELS

    big = np.full((5000, 5000), 255, dtype=np.uint8)  # 25 MP
    out = preprocess(big, PreprocessOptions(mode="none"))
    h, w = out.shape[:2]
    assert h * w <= MAX_WORK_PIXELS
    assert h == w  # mantém a proporção
    assert h > 3900


def test_preprocess_custom_max_pixels() -> None:
    img = np.full((1000, 1000), 255, dtype=np.uint8)
    out = preprocess(img, PreprocessOptions(mode="none", max_pixels=250_000))
    assert out.shape[:2] == (500, 500)


def _png_header_only(width: int, height: int) -> bytes:
    """PNG com cabeçalho de dimensões enormes (sem dados de imagem)."""
    import struct
    import zlib

    def chunk(kind: bytes, data: bytes) -> bytes:
        crc = struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
        return struct.pack(">I", len(data)) + kind + data + crc

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IEND", b"")


@pytest.mark.parametrize("size", [(9400, 9400), (20000, 20000)])
def test_decode_rejects_pixel_bomb(size: tuple[int, int]) -> None:
    with pytest.raises(InvalidImageError, match="megapixels"):
        decode_image(_png_header_only(*size))


def test_decode_reduces_large_image() -> None:
    from ltts.preprocess import MAX_WORK_PIXELS

    img = Image.new("L", (6000, 4000), 255)  # 24 MP
    out = decode_image(_png(img))
    assert out.ndim == 3 and out.shape[2] == 3
    assert out.shape[0] * out.shape[1] <= MAX_WORK_PIXELS
    assert out.shape[1] > out.shape[0]


def test_decode_reduces_large_jpeg() -> None:
    from ltts.preprocess import MAX_WORK_PIXELS

    img = Image.new("RGB", (6000, 4000), "white")
    out = decode_image(_png(img, "JPEG", quality=50))
    assert out.shape[0] * out.shape[1] <= MAX_WORK_PIXELS
