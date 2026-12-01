"""Testes de ltts.pdf (PDFs gerados localmente, sem rede)."""

from __future__ import annotations

import io

import numpy as np
import pytest
from conftest import render_text_image

from ltts.errors import InvalidPdfError
from ltts.pdf import PdfPage, count_pages, iter_pages, normalize_text

EMBEDDED_PHRASE = "Ola mundo PDF texto embutido aqui"


def make_text_pdf(phrase: str = EMBEDDED_PHRASE, pages: int = 1) -> bytes:
    """Monta à mão um PDF mínimo com texto embutido (Helvetica), com xref correto."""
    stream = f"BT /F1 24 Tf 72 700 Td ({phrase}) Tj ET".encode("latin-1")
    page_ids = [4 + 2 * i for i in range(pages)]
    objects: dict[int, bytes] = {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: (
            f"<< /Type /Pages /Kids [{' '.join(f'{p} 0 R' for p in page_ids)}] /Count {pages} >>"
        ).encode(),
        3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    }
    for pid in page_ids:
        objects[pid] = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {pid + 1} 0 R >>"
        ).encode()
        objects[pid + 1] = (
            f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream"
        )

    out = bytearray(b"%PDF-1.4\n")
    offsets: dict[int, int] = {}
    for num in sorted(objects):
        offsets[num] = len(out)
        out += f"{num} 0 obj\n".encode() + objects[num] + b"\nendobj\n"
    xref_pos = len(out)
    size = max(objects) + 1
    out += f"xref\n0 {size}\n".encode()
    out += b"0000000000 65535 f \n"
    for num in range(1, size):
        out += f"{offsets[num]:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode()
    return bytes(out)


def make_image_pdf(pages: int = 1) -> bytes:
    """PDF só com imagem (sem texto embutido), gerado pelo Pillow."""
    imgs = [render_text_image(f"Pagina {i + 1} digitalizada") for i in range(pages)]
    buf = io.BytesIO()
    imgs[0].save(buf, "PDF", save_all=True, append_images=imgs[1:], resolution=100.0)
    return buf.getvalue()


class FakeOcr:
    """OcrEngine falso: registra as chamadas e devolve um OcrResult fixo."""

    def __init__(self, text: str = "texto do ocr") -> None:
        self.text = text
        self.calls: list[np.ndarray] = []

    def read(self, img: np.ndarray, min_confidence: float = 0.25):
        from ltts.ocr import OcrResult

        self.calls.append(img)
        return OcrResult(text=self.text, lines=[], text_type="sentence", elapsed_ms=1.0)


def test_count_pages() -> None:
    assert count_pages(make_text_pdf()) == 1
    assert count_pages(make_text_pdf(pages=3)) == 3
    assert count_pages(make_image_pdf(pages=2)) == 2


@pytest.mark.parametrize("data", [b"", b"isto nao e um pdf", b"%PDF-1.4\nlixo"])
def test_invalid_bytes(data: bytes) -> None:
    with pytest.raises(InvalidPdfError):
        count_pages(data)
    with pytest.raises(InvalidPdfError):
        list(iter_pages(data, ocr=FakeOcr()))


def test_embedded_text_skips_ocr() -> None:
    fake = FakeOcr()
    pages = list(iter_pages(make_text_pdf(), ocr=fake))
    assert len(pages) == 1
    assert pages[0].source == "embedded"
    assert pages[0].index == 0
    assert EMBEDDED_PHRASE in pages[0].text
    assert fake.calls == []


def test_image_pdf_uses_ocr() -> None:
    fake = FakeOcr("lido pelo ocr")
    pages = list(iter_pages(make_image_pdf(pages=2), ocr=fake, dpi=72))
    assert [p.source for p in pages] == ["ocr", "ocr"]
    assert [p.text for p in pages] == ["lido pelo ocr"] * 2
    assert len(fake.calls) == 2
    img = fake.calls[0]
    assert img.dtype == np.uint8 and img.ndim in (2, 3)


def test_force_ocr() -> None:
    fake = FakeOcr("forcado")
    pages = list(iter_pages(make_text_pdf(), ocr=fake, force_ocr=True, dpi=72))
    assert pages[0].source == "ocr"
    assert pages[0].text == "forcado"
    assert len(fake.calls) == 1


def test_max_pages() -> None:
    fake = FakeOcr()
    pages = list(iter_pages(make_text_pdf(pages=5), ocr=fake, max_pages=2))
    assert [p.index for p in pages] == [0, 1]
    with pytest.raises(ValueError):
        list(iter_pages(make_text_pdf(), ocr=fake, max_pages=0))


def test_short_embedded_text_falls_back_to_ocr() -> None:
    fake = FakeOcr()
    pages = list(iter_pages(make_text_pdf("Oi"), ocr=fake, dpi=72))
    assert pages[0].source == "ocr"
    assert len(fake.calls) == 1


def test_to_dict() -> None:
    page = PdfPage(index=2, text="abc", source="ocr")
    assert page.to_dict() == {"index": 2, "number": 3, "text": "abc", "source": "ocr"}


def test_normalize_text() -> None:
    raw = "linha 1   \r\nlinha 2\t\r\n\r\n\r\n\r\nlinha 3  \n\n"
    assert normalize_text(raw) == "linha 1\nlinha 2\n\nlinha 3"


@pytest.mark.models
def test_image_pdf_real_ocr(require_ocr_models: None) -> None:
    from ltts.ocr import OcrEngine

    pages = list(iter_pages(make_image_pdf(), ocr=OcrEngine(["pt"]), dpi=150))
    assert pages[0].source == "ocr"
    assert "pagina" in pages[0].text.lower()


# ----------------------------------------------------------------- regressões


def _blank_pdf(width_pt: float, height_pt: float) -> bytes:
    """PDF de uma página em branco com a MediaBox pedida (sem texto)."""
    objects = {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        3: f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width_pt} {height_pt}] >>".encode(),
    }
    out = bytearray(b"%PDF-1.4\n")
    offsets: dict[int, int] = {}
    for num in sorted(objects):
        offsets[num] = len(out)
        out += f"{num} 0 obj\n".encode() + objects[num] + b"\nendobj\n"
    xref_pos = len(out)
    out += b"xref\n0 4\n0000000000 65535 f \n"
    for num in range(1, 4):
        out += f"{offsets[num]:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode()
    return bytes(out)


def test_render_scale_limits_pixels() -> None:
    from ltts import pdf

    # A4 a 400 dpi cabe no limite: a escala pedida é respeitada.
    assert pdf.render_scale(595, 842, 400) == pytest.approx(400 / 72)
    # Página gigante (14400 pt): escala reduzida para caber nos limites.
    scale = pdf.render_scale(14400, 14400, 400)
    side = 14400 * scale
    assert side <= pdf.MAX_RENDER_SIDE + 1
    assert side * side <= pdf.MAX_RENDER_PIXELS * 1.01


def test_huge_page_render_is_capped() -> None:
    """PDF minúsculo com página de 2000x2000 pt a 400 dpi não aloca GBs."""
    from ltts import pdf
    from ltts.preprocess import PreprocessOptions

    fake = FakeOcr()
    pages = list(
        iter_pages(
            _blank_pdf(2000, 2000),
            ocr=fake,
            preprocess_options=PreprocessOptions(mode="none"),
            dpi=400,
        )
    )
    assert pages[0].source == "ocr"
    h, w = fake.calls[0].shape[:2]
    assert h * w <= pdf.MAX_RENDER_PIXELS * 1.01
    assert max(h, w) <= pdf.MAX_RENDER_SIDE


def test_render_returns_bgr() -> None:
    from ltts.preprocess import PreprocessOptions

    fake = FakeOcr()
    list(
        iter_pages(
            make_image_pdf(),
            ocr=fake,
            preprocess_options=PreprocessOptions(mode="none"),
            dpi=72,
        )
    )
    img = fake.calls[0]
    assert img.dtype == np.uint8 and img.ndim == 3 and img.shape[2] == 3
    assert img.mean() > 200  # fundo branco


def test_iter_pages_thread_safe() -> None:
    """PDFium não é thread-safe: várias threads lendo PDFs ao mesmo tempo não podem quebrar."""
    import threading

    text_pdf = make_text_pdf(pages=4)
    image_pdf = make_image_pdf(pages=2)
    errors: list[BaseException] = []
    results: list[int] = []

    def work(i: int) -> None:
        try:
            for _ in range(3):
                data = text_pdf if i % 2 else image_pdf
                pages = list(iter_pages(data, ocr=FakeOcr(), dpi=72, force_ocr=i % 3 == 0))
                count_pages(data)
                results.append(len(pages))
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=work, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert len(results) == 24


def test_iter_pages_close_releases_document() -> None:
    """Fechar o gerador no meio (cliente desconectou) fecha o documento sem erro."""
    gen = iter_pages(make_text_pdf(pages=3))
    first = next(gen)
    assert first.index == 0
    gen.close()
    with pytest.raises(StopIteration):
        next(gen)
