"""OCR local com EasyOCR (CPU): ordenação de linhas e classificação do texto."""

from __future__ import annotations

import re
import threading
import time
from collections import OrderedDict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from ltts import config
from ltts.errors import InvalidImageError, ModelsMissingError

TEXT_TYPE_LABELS: dict[str, str] = {
    "empty": "Nenhum texto",
    "word": "Palavra única",
    "sentence": "Frase",
    "paragraph": "Parágrafo",
}

REQUIRED_MODEL_FILES: tuple[str, ...] = ("craft_mlt_25k.pth", "latin_g2.pth")
RECOG_NETWORK = "latin_g2"
"""Reconhecedor usado para todos os idiomas oferecidos (todos são de escrita latina)."""
MAX_CACHED_ENGINES = 2
"""Quantos `OcrEngine` (cada um com seu Reader, ~110 MB) ficam em cache ao mesmo tempo."""

MODELS_MISSING_MESSAGE = (
    "Modelos do OCR (EasyOCR) não encontrados na pasta 'models/easyocr'. "
    "Execute install.bat ou 'python scripts/setup_models.py' para baixá-los (uma única vez)."
)


@dataclass
class OcrLine:
    """Uma linha de texto reconhecida."""

    text: str
    confidence: float  # 0–1
    box: list[list[float]]  # 4 pontos [x, y]

    def to_dict(self) -> dict[str, Any]:
        return {"text": self.text, "confidence": self.confidence, "box": self.box}


@dataclass
class OcrResult:
    """Resultado do OCR de uma imagem."""

    text: str
    lines: list[OcrLine] = field(default_factory=list)
    text_type: str = "empty"
    elapsed_ms: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "text": self.text,
            "lines": [line.to_dict() for line in self.lines],
            "text_type": self.text_type,
            "text_type_label": TEXT_TYPE_LABELS.get(self.text_type, self.text_type),
            "elapsed_ms": self.elapsed_ms,
        }


def classify_text(text: str) -> str:
    """Classifica o texto: vazio, palavra única, frase ou parágrafo."""
    words = (text or "").split()
    if not words:
        return "empty"
    if len(words) == 1:
        return "word"
    non_empty_lines = [ln for ln in (text or "").splitlines() if ln.strip()]
    if len(words) <= 10 and len(non_empty_lines) <= 1:
        return "sentence"
    return "paragraph"


def normalize_languages(langs: Iterable[str] | str | None) -> tuple[str, ...]:
    """Normaliza idiomas ("pt,en" ou lista), filtrando pelos suportados e ordenando."""
    if langs is None:
        return config.DEFAULT_OCR_LANGUAGES
    items: list[str] = []
    raw = [langs] if isinstance(langs, str) else list(langs)
    for entry in raw:
        if entry is None:
            continue
        items.extend(re.split(r"[\s,;]+", str(entry)))
    valid = {code.strip().lower() for code in items if code and code.strip()}
    valid &= set(config.OCR_LANGUAGES)
    if not valid:
        return config.DEFAULT_OCR_LANGUAGES
    return tuple(sorted(valid))


def models_available(model_dir: Path | None = None) -> bool:
    """True se os arquivos do EasyOCR (detector CRAFT + reconhecedor latino) existem."""
    directory = Path(model_dir) if model_dir is not None else config.EASYOCR_DIR
    return all((directory / name).is_file() for name in REQUIRED_MODEL_FILES)


# --------------------------------------------------------------------------- agrupamento


@dataclass
class _Word:
    text: str
    conf: float
    x0: float
    y0: float
    x1: float
    y1: float

    @property
    def height(self) -> float:
        return max(self.y1 - self.y0, 1e-6)

    @property
    def cy(self) -> float:
        return (self.y0 + self.y1) / 2.0


@dataclass
class _Line:
    words: list[_Word]
    y0: float
    y1: float

    @property
    def mean_height(self) -> float:
        return sum(w.height for w in self.words) / len(self.words)

    @property
    def cy(self) -> float:
        return sum(w.cy for w in self.words) / len(self.words)

    def add(self, word: _Word) -> None:
        self.words.append(word)
        self.y0 = min(self.y0, word.y0)
        self.y1 = max(self.y1, word.y1)


def _to_word(det: Sequence[Any]) -> _Word | None:
    try:
        box, text, conf = det[0], det[1], det[2]
        pts = np.asarray(box, dtype=np.float64).reshape(-1, 2)
    except (TypeError, ValueError, IndexError):
        return None
    if pts.size == 0 or not np.all(np.isfinite(pts)):
        return None
    text = str(text).strip()
    if not text:
        return None
    return _Word(
        text=text,
        conf=float(conf),
        x0=float(pts[:, 0].min()),
        y0=float(pts[:, 1].min()),
        x1=float(pts[:, 0].max()),
        y1=float(pts[:, 1].max()),
    )


def group_lines(detections: Iterable[Sequence[Any]], min_confidence: float = 0.0) -> list[OcrLine]:
    """Agrupa detecções (box, texto, confiança) em linhas na ordem de leitura.

    Palavras ficam na mesma linha quando a sobreposição vertical é >= 50% da menor
    altura (palavra x altura média da linha). Linhas de cima para baixo; palavras da
    esquerda para a direita, unidas por espaço.
    """
    words = [w for w in (_to_word(d) for d in detections) if w and w.conf >= min_confidence]
    words.sort(key=lambda w: (w.cy, w.x0))

    lines: list[_Line] = []
    for word in words:
        best: _Line | None = None
        best_ratio = 0.0
        for line in lines:
            overlap = min(word.y1, line.y1) - max(word.y0, line.y0)
            if overlap <= 0:
                continue
            ratio = overlap / min(word.height, line.mean_height)
            if ratio >= 0.5 and ratio > best_ratio:
                best, best_ratio = line, ratio
        if best is None:
            lines.append(_Line(words=[word], y0=word.y0, y1=word.y1))
        else:
            best.add(word)

    lines.sort(key=lambda ln: (ln.cy, min(w.x0 for w in ln.words)))
    result: list[OcrLine] = []
    for line in lines:
        line.words.sort(key=lambda w: w.x0)
        x0 = min(w.x0 for w in line.words)
        x1 = max(w.x1 for w in line.words)
        y0, y1 = line.y0, line.y1
        conf = sum(w.conf for w in line.words) / len(line.words)
        result.append(
            OcrLine(
                text=" ".join(w.text for w in line.words),
                confidence=round(min(1.0, max(0.0, conf)), 4),
                box=[[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
            )
        )
    return result


# --------------------------------------------------------------------------- engine


def _looks_like_missing_model(exc: BaseException) -> bool:
    msg = str(exc).lower()
    return any(key in msg for key in ("download", "missing", "not found", "no such file"))


class OcrEngine:
    """Leitor EasyOCR carregado sob demanda (CPU, sem downloads). Thread-safe."""

    def __init__(
        self, languages: Iterable[str] | str | None = None, model_dir: Path | None = None
    ) -> None:
        self.languages: tuple[str, ...] = normalize_languages(languages)
        self.model_dir: Path = Path(model_dir) if model_dir is not None else config.EASYOCR_DIR
        self._reader: Any = None
        self._lock = threading.Lock()

    @property
    def loaded(self) -> bool:
        return self._reader is not None

    def _load(self) -> Any:
        """Carrega o `easyocr.Reader` (chamar com o lock adquirido)."""
        if self._reader is not None:
            return self._reader
        if not models_available(self.model_dir):
            raise ModelsMissingError(MODELS_MISSING_MESSAGE)
        try:
            import easyocr  # import preguiçoso (pesado: torch)
        except ImportError as exc:
            raise ModelsMissingError(
                "EasyOCR não está instalado. Execute install.bat para instalar as dependências."
            ) from exc
        try:
            self._reader = easyocr.Reader(
                list(self.languages),
                gpu=False,
                # Fixa o reconhecedor latino (o único baixado). Sem isso, só ["en"] faria o
                # EasyOCR pedir english_g2.pth, que não existe em models/.
                recog_network=RECOG_NETWORK,
                model_storage_directory=str(self.model_dir),
                user_network_directory=str(self.model_dir / "user_network"),
                download_enabled=False,
                verbose=False,
            )
        except FileNotFoundError as exc:
            raise ModelsMissingError(MODELS_MISSING_MESSAGE) from exc
        except Exception as exc:
            if _looks_like_missing_model(exc):
                raise ModelsMissingError(MODELS_MISSING_MESSAGE) from exc
            raise
        return self._reader

    def load(self) -> None:
        """Carrega o modelo antecipadamente (opcional)."""
        with self._lock:
            self._load()

    def read(self, img: np.ndarray, min_confidence: float = 0.25) -> OcrResult:
        """Reconhece o texto de uma imagem (cinza ou BGR uint8)."""
        if not isinstance(img, np.ndarray) or img.size == 0 or img.ndim not in (2, 3):
            raise InvalidImageError("Imagem inválida ou vazia para o OCR.")
        if img.ndim == 3 and img.shape[2] != 3 or img.dtype != np.uint8:
            from ltts.preprocess import ensure_bgr

            img = ensure_bgr(img)
        img = np.ascontiguousarray(img)
        start = time.perf_counter()
        with self._lock:
            reader = self._load()
            detections = reader.readtext(img, detail=1, paragraph=False)
        lines = group_lines(detections, min_confidence)
        text = "\n".join(line.text for line in lines)
        elapsed = (time.perf_counter() - start) * 1000.0
        return OcrResult(
            text=text,
            lines=lines,
            text_type=classify_text(text),
            elapsed_ms=round(elapsed, 1),
        )


_engines: OrderedDict[tuple[str, ...], OcrEngine] = OrderedDict()
_engines_lock = threading.Lock()


def get_engine(languages: Iterable[str] | str | None = None) -> OcrEngine:
    """Retorna um `OcrEngine` em cache para o conjunto (normalizado) de idiomas.

    O cache é LRU com no máximo MAX_CACHED_ENGINES entradas, para a memória não crescer
    a cada combinação de idiomas escolhida na interface.
    """
    langs = normalize_languages(languages)
    key = tuple(sorted(langs))
    with _engines_lock:
        engine = _engines.get(key)
        if engine is None:
            engine = OcrEngine(key)
            _engines[key] = engine
        _engines.move_to_end(key)
        while len(_engines) > MAX_CACHED_ENGINES:
            _engines.popitem(last=False)
        return engine
