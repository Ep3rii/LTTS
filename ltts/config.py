"""Configuração central: caminhos de modelos, catálogo de vozes e idiomas.

Nada aqui acessa a rede. Os downloads acontecem apenas em `scripts/setup_models.py`.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

PROJECT_ROOT: Path = Path(__file__).resolve().parent.parent
MODELS_DIR: Path = Path(os.environ.get("LTTS_MODELS_DIR", PROJECT_ROOT / "models")).resolve()
EASYOCR_DIR: Path = MODELS_DIR / "easyocr"
PIPER_DIR: Path = MODELS_DIR / "piper"
STATIC_DIR: Path = Path(__file__).resolve().parent / "static"

HOST: str = os.environ.get("LTTS_HOST", "127.0.0.1")
PORT: int = int(os.environ.get("LTTS_PORT", "8000"))

# Modo celular / rede local (python -m ltts --lan): HTTPS autoassinado + pareamento.
CERT_DIR: Path = Path(os.environ.get("LTTS_CERT_DIR", PROJECT_ROOT / "certs")).resolve()
LAN_PORT: int = int(os.environ.get("LTTS_LAN_PORT", "8443"))

# Limites de upload (bytes)
MAX_IMAGE_BYTES: int = 25 * 1024 * 1024
MAX_PDF_BYTES: int = 100 * 1024 * 1024
MAX_BATCH_FILES: int = 50
MAX_PDF_PAGES: int = 300
MAX_TTS_CHARS: int = 20_000

# Idiomas de OCR oferecidos. Todos usam o modelo de reconhecimento latino do
# EasyOCR (latin_g2) + detector CRAFT, então baixar um cobre todos.
OCR_LANGUAGES: dict[str, str] = {
    "pt": "Português",
    "en": "Inglês",
    "es": "Espanhol",
    "fr": "Francês",
    "de": "Alemão",
    "it": "Italiano",
}
DEFAULT_OCR_LANGUAGES: tuple[str, ...] = ("pt", "en")

PIPER_VOICES_BASE_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0"


@dataclass(frozen=True)
class VoiceSpec:
    id: str  # ex.: "pt_BR-faber-medium" (= nome do arquivo .onnx sem extensão)
    lang: str  # código curto: "pt", "en", "es"...
    locale: str  # ex.: "pt_BR"
    name: str  # rótulo amigável para a UI
    quality: str  # "low" | "medium" | "high"
    default: bool = False  # baixada por padrão pelo setup

    @property
    def onnx_path(self) -> Path:
        return PIPER_DIR / f"{self.id}.onnx"

    @property
    def config_path(self) -> Path:
        return PIPER_DIR / f"{self.id}.onnx.json"

    @property
    def remote_dir(self) -> str:
        # ex.: pt/pt_BR/faber/medium
        speaker = self.id.split("-")[1]
        return f"{self.lang}/{self.locale}/{speaker}/{self.quality}"

    @property
    def onnx_url(self) -> str:
        return f"{PIPER_VOICES_BASE_URL}/{self.remote_dir}/{self.id}.onnx"

    @property
    def config_url(self) -> str:
        return f"{PIPER_VOICES_BASE_URL}/{self.remote_dir}/{self.id}.onnx.json"


VOICES: tuple[VoiceSpec, ...] = (
    VoiceSpec("pt_BR-faber-medium", "pt", "pt_BR", "Faber (pt-BR)", "medium", default=True),
    VoiceSpec("en_US-lessac-medium", "en", "en_US", "Lessac (en-US)", "medium", default=True),
    VoiceSpec("es_ES-davefx-medium", "es", "es_ES", "Davefx (es-ES)", "medium"),
)
VOICES_BY_ID: dict[str, VoiceSpec] = {v.id: v for v in VOICES}
DEFAULT_VOICE_ID: str = "pt_BR-faber-medium"
