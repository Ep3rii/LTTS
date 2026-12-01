"""Leitura de PDF: usa o texto embutido quando existir; senão faz OCR da página renderizada."""

from __future__ import annotations

import math
import re
import threading
from collections.abc import Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

import cv2
import numpy as np
import pypdfium2 as pdfium

from ltts.config import MAX_PDF_PAGES
from ltts.errors import InvalidPdfError

if TYPE_CHECKING:
    from ltts.ocr import OcrEngine
    from ltts.preprocess import PreprocessOptions

MIN_EMBEDDED_CHARS = 20
"""Mínimo de caracteres úteis (não brancos) para confiar no texto embutido."""

_MULTI_BLANK = re.compile(r"\n{3,}")

MAX_RENDER_PIXELS = 16_000_000
"""Limite de pixels do bitmap renderizado (A4 a 400 dpi cabe; pranchas grandes são reduzidas)."""
MAX_RENDER_SIDE = 8000
"""Limite do maior lado (px) do bitmap renderizado."""

_PDFIUM_LOCK = threading.RLock()
"""O PDFium não é thread-safe (nem com documentos diferentes) e o pypdfium2 não tem lock.
Toda chamada ao PDFium neste módulo é feita segurando este lock; o pré-processamento e o
OCR rodam fora dele para não serializar o trabalho pesado."""


@dataclass
class PdfPage:
    """Texto de uma página do PDF."""

    index: int  # 0-based
    text: str
    source: Literal["embedded", "ocr"]

    def to_dict(self) -> dict:
        return {
            "index": self.index,
            "number": self.index + 1,
            "text": self.text,
            "source": self.source,
        }


def _open(data: bytes) -> pdfium.PdfDocument:
    """Abre o PDF a partir de bytes ou levanta InvalidPdfError."""
    if not data:
        raise InvalidPdfError("O arquivo PDF está vazio.")
    try:
        with _PDFIUM_LOCK:
            return pdfium.PdfDocument(bytes(data))
    except pdfium.PdfiumError as exc:
        msg = str(exc).lower()
        if "password" in msg or "security" in msg:
            raise InvalidPdfError("O PDF está protegido por senha e não pode ser lido.") from exc
        raise InvalidPdfError("Arquivo PDF inválido ou corrompido.") from exc


def normalize_text(text: str) -> str:
    """Normaliza o texto embutido: quebras de linha, espaços finais e linhas vazias."""
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    lines = [line.rstrip() for line in text.split("\n")]
    text = "\n".join(lines)
    text = _MULTI_BLANK.sub("\n\n", text)
    return text.strip("\n")


def _useful_chars(text: str) -> int:
    return sum(1 for ch in text if not ch.isspace())


def count_pages(data: bytes) -> int:
    """Número de páginas do PDF. Levanta InvalidPdfError."""
    doc = _open(data)
    with _PDFIUM_LOCK:
        try:
            return len(doc)
        finally:
            doc.close()


def _embedded_text(page: pdfium.PdfPage) -> str:
    """Texto embutido da página (chamar com _PDFIUM_LOCK)."""
    textpage = page.get_textpage()
    try:
        return textpage.get_text_bounded()
    finally:
        textpage.close()


def render_scale(width_pt: float, height_pt: float, dpi: int) -> float:
    """Escala de renderização: `dpi`/72, reduzida para respeitar os limites de pixels."""
    scale = dpi / 72
    w = max(float(width_pt), 1.0)
    h = max(float(height_pt), 1.0)
    scale = min(scale, MAX_RENDER_SIDE / max(w, h))
    scale = min(scale, math.sqrt(MAX_RENDER_PIXELS / (w * h)))
    return max(scale, 1e-3)


def _render_bgr(page: pdfium.PdfPage, dpi: int) -> np.ndarray:
    """Renderiza a página em BGR uint8 (chamar com _PDFIUM_LOCK); devolve uma cópia própria."""
    width_pt, height_pt = page.get_size()
    bitmap = page.render(scale=render_scale(width_pt, height_pt, dpi))
    try:
        arr = bitmap.to_numpy()
        mode = bitmap.mode
        if arr.ndim == 2:
            out = cv2.cvtColor(arr, cv2.COLOR_GRAY2BGR)
        elif mode == "BGR":
            out = np.array(arr, dtype=np.uint8, copy=True)
        elif mode in ("BGRA", "BGRX"):
            out = cv2.cvtColor(arr, cv2.COLOR_BGRA2BGR)
        elif mode == "RGB":
            out = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
        elif mode in ("RGBA", "RGBX"):
            out = cv2.cvtColor(arr, cv2.COLOR_RGBA2BGR)
        else:  # formato inesperado: caminho genérico via Pillow
            out = np.asarray(bitmap.to_pil().convert("RGB"))[:, :, ::-1]
    finally:
        bitmap.close()
    return np.ascontiguousarray(out)


def iter_pages(
    data: bytes,
    *,
    ocr: OcrEngine | None = None,
    preprocess_options: PreprocessOptions | None = None,
    dpi: int = 200,
    force_ocr: bool = False,
    max_pages: int = MAX_PDF_PAGES,
) -> Iterator[PdfPage]:
    """Percorre as páginas do PDF (até max_pages) devolvendo o texto de cada uma.

    Usa o texto embutido se tiver >= 20 caracteres úteis e force_ocr=False; senão
    renderiza a página em `dpi`, pré-processa e aplica OCR.
    """
    if dpi < 36 or dpi > 600:
        raise ValueError("A resolução (dpi) deve ficar entre 36 e 600.")
    if max_pages < 1:
        raise ValueError("O número máximo de páginas deve ser pelo menos 1.")

    doc = _open(data)
    try:
        with _PDFIUM_LOCK:
            total = min(len(doc), max_pages)
        for index in range(total):
            text = ""
            img: np.ndarray | None = None
            with _PDFIUM_LOCK:
                try:
                    page = doc[index]
                except pdfium.PdfiumError as exc:
                    raise InvalidPdfError(f"Não foi possível ler a página {index + 1}.") from exc
                try:
                    if not force_ocr:
                        try:
                            text = normalize_text(_embedded_text(page))
                        except pdfium.PdfiumError:
                            text = ""
                    if force_ocr or _useful_chars(text) < MIN_EMBEDDED_CHARS:
                        img = _render_bgr(page, dpi)
                finally:
                    page.close()
            if img is None:
                result = PdfPage(index=index, text=text, source="embedded")
            else:
                # Fora do lock: pré-processamento e OCR podem rodar em paralelo.
                from ltts.preprocess import preprocess

                prepared = preprocess(img, preprocess_options)
                del img
                if ocr is None:
                    from ltts.ocr import get_engine

                    ocr = get_engine()
                result = PdfPage(index=index, text=ocr.read(prepared).text, source="ocr")
            yield result
    finally:
        with _PDFIUM_LOCK:
            doc.close()
