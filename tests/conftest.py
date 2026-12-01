"""Fixtures compartilhadas.

Testes que precisam de modelos reais devem usar as fixtures `require_ocr_models`
ou `require_tts_voice` (e a marca `@pytest.mark.models`); são pulados se os modelos
não estiverem em `models/` (rode `python scripts/setup_models.py`).
"""

from __future__ import annotations

import io

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

from ltts import config


def _font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for name in ("arial.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def render_text_image(
    text: str, size: tuple[int, int] = (900, 220), font_size: int = 48
) -> Image.Image:
    """Gera uma imagem RGB com texto preto sobre fundo branco."""
    img = Image.new("RGB", size, "white")
    draw = ImageDraw.Draw(img)
    draw.multiline_text((30, 40), text, fill="black", font=_font(font_size), spacing=12)
    return img


@pytest.fixture
def text_image() -> Image.Image:
    return render_text_image("Olá mundo\nLeitura de texto")


@pytest.fixture
def text_image_bytes(text_image: Image.Image) -> bytes:
    buf = io.BytesIO()
    text_image.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def text_image_bgr(text_image: Image.Image) -> np.ndarray:
    return np.ascontiguousarray(np.array(text_image)[:, :, ::-1])


@pytest.fixture
def require_ocr_models() -> None:
    if not (
        (config.EASYOCR_DIR / "craft_mlt_25k.pth").exists()
        and (config.EASYOCR_DIR / "latin_g2.pth").exists()
    ):
        pytest.skip("Modelos do EasyOCR ausentes (rode scripts/setup_models.py)")


@pytest.fixture
def require_tts_voice() -> str:
    voice = config.VOICES_BY_ID[config.DEFAULT_VOICE_ID]
    if not (voice.onnx_path.exists() and voice.config_path.exists()):
        pytest.skip("Voz Piper padrão ausente (rode scripts/setup_models.py)")
    return voice.id
