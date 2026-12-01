"""Decodificação, normalização e pré-processamento de imagens para o OCR."""

from __future__ import annotations

import io
import math
from dataclasses import dataclass
from typing import Any, Literal

import cv2
import numpy as np
from PIL import Image, UnidentifiedImageError

from ltts.errors import InvalidImageError

Mode = Literal["auto", "manual", "none"]
_MODES: tuple[str, ...] = ("auto", "manual", "none")

# Faixa de ângulos (graus) em que o deskew é aplicado.
_DESKEW_MIN_ANGLE = 0.5
_DESKEW_MAX_ANGLE = 30.0

MAX_WORK_PIXELS = 16_000_000
"""Área máxima (px) da imagem de trabalho; acima disso ela é reduzida mantendo a proporção.
Limitar pela área (e não pelo maior lado) preserva a legibilidade de imagens altas, como
prints de página inteira e recibos."""
MAX_WORK_SIDE = 12_000
"""Maior lado máximo (px) da imagem de trabalho."""
MAX_DECODE_PIXELS = 60_000_000
"""Imagens acima disso são recusadas antes de decodificar (proteção contra bomba de pixels)."""


@dataclass
class PreprocessOptions:
    """Opções de pré-processamento (ver docs/ARCHITECTURE.md)."""

    mode: Mode = "auto"
    alpha: float = 1.2  # contraste (manual), 0.5–3.0
    beta: int = 0  # brilho (manual), -100–100
    threshold: int | None = None  # manual: None = Otsu; 0–255 = limiar fixo
    binarize: bool = False  # manual: aplicar limiarização
    deskew: bool = True  # auto e manual: endireitar texto inclinado
    max_side: int = MAX_WORK_SIDE  # redimensiona se o maior lado passar disso
    max_pixels: int = MAX_WORK_PIXELS  # redimensiona se a área (largura x altura) passar disso


# --------------------------------------------------------------------------- decodificação


def _to_uint8(arr: np.ndarray) -> np.ndarray:
    """Converte um array numérico qualquer para uint8 (0–255)."""
    if arr.dtype == np.uint8:
        return arr
    if arr.dtype == np.bool_:
        return arr.astype(np.uint8) * 255
    if arr.dtype == np.uint16:
        if arr.size and int(arr.max()) <= 255:
            return arr.astype(np.uint8)
        return (arr.astype(np.float32) / 257.0).round().clip(0, 255).astype(np.uint8)
    data = arr.astype(np.float64)
    if data.size == 0:
        return data.astype(np.uint8)
    lo, hi = float(np.nanmin(data)), float(np.nanmax(data))
    if np.issubdtype(arr.dtype, np.floating) and lo >= 0.0 and hi <= 1.0:
        data = data * 255.0
    elif lo < 0.0 or hi > 255.0:
        data = (data - lo) * (255.0 / (hi - lo)) if hi > lo else np.zeros_like(data)
    return np.nan_to_num(data).round().clip(0, 255).astype(np.uint8)


def _composite_on_white(rgba: Image.Image) -> Image.Image:
    """Compõe uma imagem RGBA sobre fundo branco e retorna RGB."""
    background = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
    return Image.alpha_composite(background, rgba).convert("RGB")


def _pil_to_rgb(img: Image.Image) -> Image.Image | np.ndarray:
    """Normaliza o modo da imagem Pillow para RGB (ou array 2D uint8 em cinza)."""
    mode = img.mode
    if mode == "P":
        has_alpha = "transparency" in img.info or (
            img.palette is not None and img.palette.mode == "RGBA"
        )
        return _composite_on_white(img.convert("RGBA")) if has_alpha else img.convert("RGB")
    if mode in ("RGBA", "LA", "PA", "RGBa", "La"):
        return _composite_on_white(img.convert("RGBA"))
    if mode == "RGB":
        return img
    if mode == "L":
        return np.asarray(img, dtype=np.uint8)
    if mode == "1":
        return np.asarray(img.convert("L"), dtype=np.uint8)
    if mode.startswith("I") or mode == "F":
        return _to_uint8(np.asarray(img))
    # CMYK, YCbCr, LAB, HSV etc.
    return img.convert("RGB")


_EXIF_TRANSPOSE: dict[int, Image.Transpose] = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}
"""Valor da tag EXIF Orientation -> transposição equivalente (mesma tabela do ImageOps)."""


def _check_pixels(size: tuple[int, int]) -> None:
    """Recusa imagens com resolução absurda antes de decodificá-las."""
    w, h = size
    if w * h > MAX_DECODE_PIXELS:
        raise InvalidImageError(
            f"Imagem com resolução grande demais ({w}x{h}, {w * h / 1e6:.0f} megapixels). "
            f"O máximo é {MAX_DECODE_PIXELS / 1e6:.0f} megapixels; reduza a imagem e tente de novo."
        )


_PIL_RESIZE_MODES = frozenset({"L", "LA", "RGB", "RGBA", "CMYK", "YCbCr", "I", "F"})


def _reduce_pil(img: Image.Image) -> Image.Image:
    """Reduz no próprio Pillow, antes de virar array, imagens acima dos limites de trabalho.

    Evita cópias numpy em tamanho cheio. Modos sem reamostragem de qualidade (P, 1...)
    são reduzidos depois, com OpenCV.
    """
    w, h = img.size
    scale = _limit_scale(w, h, MAX_WORK_SIDE, MAX_WORK_PIXELS)
    if scale >= 1.0 or img.mode not in _PIL_RESIZE_MODES:
        return img
    size = (max(1, int(w * scale)), max(1, int(h * scale)))
    return img.resize(size, Image.Resampling.LANCZOS, reducing_gap=3.0)


def _resize_limits(img: np.ndarray) -> np.ndarray:
    """Reduz para caber em MAX_WORK_PIXELS/MAX_WORK_SIDE (sem copiar se já couber)."""
    h, w = img.shape[:2]
    scale = _limit_scale(w, h, MAX_WORK_SIDE, MAX_WORK_PIXELS)
    if scale >= 1.0:
        return img
    size = (max(1, int(w * scale)), max(1, int(h * scale)))
    return cv2.resize(img, size, interpolation=cv2.INTER_AREA)


def _limit_scale(w: int, h: int, max_side: int, max_pixels: int) -> float:
    """Fator (<= 1) para a imagem caber nos limites de lado e de área (0 = sem limite)."""
    scale = 1.0
    if max_side and max_side > 0 and max(w, h) > max_side:
        scale = min(scale, max_side / float(max(w, h)))
    if max_pixels and max_pixels > 0 and w * h > max_pixels:
        scale = min(scale, math.sqrt(max_pixels / float(w * h)))
    return scale


def decode_image(data: bytes) -> np.ndarray:
    """Decodifica bytes de imagem (JPG/PNG/WEBP/BMP/TIFF/GIF) em BGR uint8 de 3 canais."""
    if not data:
        raise InvalidImageError("Arquivo de imagem vazio.")
    try:
        with Image.open(io.BytesIO(data)) as img:
            img.seek(0)  # GIF/TIFF animado: primeiro quadro
            _check_pixels(img.size)
            if img.format == "JPEG" and img.size[0] * img.size[1] > MAX_WORK_PIXELS:
                # Decodifica o JPEG já reduzido (1/2, 1/4, 1/8), economizando memória.
                factor = math.sqrt(img.size[0] * img.size[1] / MAX_WORK_PIXELS)
                img.draft(
                    img.mode,
                    (math.ceil(img.size[0] / factor), math.ceil(img.size[1] / factor)),
                )
            img.load()
            orientation = img.getexif().get(0x0112, 1)  # tag EXIF Orientation
            img = _reduce_pil(img)  # reduz antes de girar (menos memória)
            method = _EXIF_TRANSPOSE.get(orientation)
            if method is not None:
                # Gira só quando a tag pede (exif_transpose copiaria a imagem inteira sempre).
                img = img.transpose(method)
            normalized = _pil_to_rgb(img)
            if isinstance(normalized, np.ndarray):
                gray = np.ascontiguousarray(normalized)
                if gray.ndim != 2:
                    raise InvalidImageError("Formato de imagem não suportado.")
                result = cv2.cvtColor(_resize_limits(gray), cv2.COLOR_GRAY2BGR)
            else:
                if normalized.mode != "RGB":
                    normalized = normalized.convert("RGB")
                rgb = np.asarray(normalized, dtype=np.uint8)
                result = cv2.cvtColor(_resize_limits(rgb), cv2.COLOR_RGB2BGR)
    except InvalidImageError:
        raise
    except Image.DecompressionBombError as exc:
        raise InvalidImageError(
            "Imagem com resolução grande demais. "
            f"O máximo é {MAX_DECODE_PIXELS / 1e6:.0f} megapixels; reduza a imagem e tente de novo."
        ) from exc
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError) as exc:
        raise InvalidImageError(
            "Não foi possível ler a imagem. Envie um arquivo JPG, PNG, WEBP, BMP, TIFF ou GIF."
        ) from exc
    except Exception as exc:  # DecompressionBombError e afins
        raise InvalidImageError(f"Não foi possível ler a imagem: {exc}") from exc
    if result.size == 0 or result.shape[0] < 1 or result.shape[1] < 1:
        raise InvalidImageError("A imagem está vazia.")
    return result


def ensure_bgr(img: np.ndarray) -> np.ndarray:
    """Garante BGR uint8 de 3 canais (cinza -> BGR; BGRA -> composto sobre branco)."""
    if not isinstance(img, np.ndarray) or img.size == 0:
        raise InvalidImageError("Imagem inválida ou vazia.")
    if img.ndim == 3 and img.shape[2] == 1:
        img = img[:, :, 0]
    if img.ndim == 2:
        return cv2.cvtColor(np.ascontiguousarray(_to_uint8(img)), cv2.COLOR_GRAY2BGR)
    if img.ndim != 3:
        raise InvalidImageError("Formato de imagem não suportado.")
    channels = img.shape[2]
    if channels == 3:
        return np.ascontiguousarray(_to_uint8(img))
    if channels == 4:
        alpha_f = img[:, :, 3].astype(np.float32)
        if img.dtype != np.uint8:
            alpha_f = _to_uint8(img[:, :, 3]).astype(np.float32)
        alpha_f = (alpha_f / 255.0)[:, :, None]
        color = _to_uint8(img[:, :, :3]).astype(np.float32)
        out = color * alpha_f + 255.0 * (1.0 - alpha_f)
        return np.ascontiguousarray(out.round().clip(0, 255).astype(np.uint8))
    raise InvalidImageError(f"Número de canais não suportado: {channels}.")


# --------------------------------------------------------------------------- utilitários


def _to_gray(img: np.ndarray) -> np.ndarray:
    if img.ndim == 2:
        return img.copy()
    return cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)


def _resize_to_limits(img: np.ndarray, max_side: int, max_pixels: int) -> np.ndarray:
    """Reduz mantendo a proporção para caber nos limites; sempre devolve uma nova cópia."""
    h, w = img.shape[:2]
    scale = _limit_scale(w, h, max_side, max_pixels)
    if scale < 1.0:
        size = (max(1, int(w * scale)), max(1, int(h * scale)))
        return cv2.resize(img, size, interpolation=cv2.INTER_AREA)
    return img.copy()


def _text_mask(gray: np.ndarray) -> np.ndarray:
    """Máscara binária (255 = texto), assumindo que o texto é minoria na imagem."""
    blur = cv2.GaussianBlur(gray, (3, 3), 0)
    _, mask = cv2.threshold(blur, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    if cv2.countNonZero(mask) > mask.size // 2:  # fundo escuro, texto claro
        mask = cv2.bitwise_not(mask)
    return mask


def _edge_angle(points: np.ndarray) -> float:
    """Ângulo (graus, em (-45, 45]) da maior aresta de um retângulo de 4 pontos."""
    best_len, best_angle = -1.0, 0.0
    for i in range(4):
        (x1, y1), (x2, y2) = points[i], points[(i + 1) % 4]
        dx, dy = float(x2 - x1), float(y2 - y1)
        length = math.hypot(dx, dy)
        if length > best_len:
            best_len = length
            best_angle = math.degrees(math.atan2(dy, dx))
    # Normaliza para (-90, 90] e depois para (-45, 45]
    while best_angle <= -90.0:
        best_angle += 180.0
    while best_angle > 90.0:
        best_angle -= 180.0
    if best_angle > 45.0:
        best_angle -= 90.0
    elif best_angle <= -45.0:
        best_angle += 90.0
    return best_angle


def estimate_skew_angle(img: np.ndarray) -> float:
    """Estima a inclinação do texto em graus (positivo = desce para a direita).

    Junta as palavras em faixas de linha (dilatação horizontal) e usa a mediana
    ponderada dos ângulos de `minAreaRect` das faixas alongadas; se não houver
    faixas confiáveis, usa o `minAreaRect` de todos os pixels de texto.
    Retorna 0.0 quando não há texto suficiente.
    """
    gray = _to_gray(img) if img.ndim == 3 else img
    h, w = gray.shape[:2]
    if h < 8 or w < 8:
        return 0.0
    # Trabalha numa cópia reduzida para velocidade.
    scale = min(1.0, 1000.0 / max(h, w))
    small = (
        cv2.resize(gray, (max(1, round(w * scale)), max(1, round(h * scale))), cv2.INTER_AREA)
        if scale < 1.0
        else gray
    )
    mask = _text_mask(small)
    count = cv2.countNonZero(mask)
    if count < 20:
        return 0.0

    # Altura típica de caractere para dimensionar o kernel.
    n, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    heights = stats[1:, cv2.CC_STAT_HEIGHT] if n > 1 else np.array([10])
    char_h = float(np.median(heights)) if heights.size else 10.0
    char_h = max(3.0, min(char_h, small.shape[0] / 4.0))
    kw = max(3, int(round(char_h * 1.5)))
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (kw, 1))
    merged = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)

    contours, _ = cv2.findContours(merged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    angles: list[float] = []
    weights: list[float] = []
    for cnt in contours:
        if len(cnt) < 5:
            continue
        rect = cv2.minAreaRect(cnt)
        (rw, rh) = rect[1]
        long_side, short_side = max(rw, rh), min(rw, rh)
        if short_side < 2 or long_side < 3 * short_side or long_side < 2 * char_h:
            continue
        angles.append(_edge_angle(cv2.boxPoints(rect)))
        weights.append(long_side)

    if len(angles) >= 1:
        order = np.argsort(angles)
        a = np.asarray(angles)[order]
        wts = np.asarray(weights)[order]
        cum = np.cumsum(wts)
        return float(a[int(np.searchsorted(cum, cum[-1] / 2.0))])

    coords = cv2.findNonZero(mask)
    if coords is None or len(coords) < 20:
        return 0.0
    rect = cv2.minAreaRect(coords)
    (rw, rh) = rect[1]
    if min(rw, rh) <= 0 or max(rw, rh) < 1.5 * min(rw, rh):
        return 0.0  # bloco quase quadrado: ângulo não confiável
    return _edge_angle(cv2.boxPoints(rect))


def _rotate(img: np.ndarray, angle: float) -> np.ndarray:
    """Gira a imagem `angle` graus (anti-horário) expandindo a tela; borda = cor de fundo."""
    h, w = img.shape[:2]
    center = (w / 2.0, h / 2.0)
    matrix = cv2.getRotationMatrix2D(center, angle, 1.0)
    cos, sin = abs(matrix[0, 0]), abs(matrix[0, 1])
    new_w = int(math.ceil(h * sin + w * cos))
    new_h = int(math.ceil(h * cos + w * sin))
    matrix[0, 2] += new_w / 2.0 - center[0]
    matrix[1, 2] += new_h / 2.0 - center[1]
    if img.ndim == 2:
        border: Any = int(np.median(img))
    else:
        border = tuple(int(v) for v in np.median(img.reshape(-1, img.shape[2]), axis=0))
    return cv2.warpAffine(
        img,
        matrix,
        (new_w, new_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=border,
    )


def deskew(img: np.ndarray) -> np.ndarray:
    """Endireita texto inclinado entre 0,5° e 30°; caso contrário retorna uma cópia."""
    angle = estimate_skew_angle(img)
    if _DESKEW_MIN_ANGLE <= abs(angle) <= _DESKEW_MAX_ANGLE:
        return _rotate(img, angle)
    return img.copy()


# --------------------------------------------------------------------------- pipeline


def preprocess(img_bgr: np.ndarray, opts: PreprocessOptions | None = None) -> np.ndarray:
    """Aplica o pré-processamento; retorna uint8 2D (cinza) ou BGR. Não altera a entrada."""
    opts = opts or PreprocessOptions()
    if not isinstance(img_bgr, np.ndarray) or img_bgr.size == 0:
        raise InvalidImageError("Imagem inválida ou vazia.")
    img = img_bgr
    if img.ndim == 3 and img.shape[2] == 1:
        img = img[:, :, 0]
    if img.ndim == 3 and img.shape[2] == 4 or img.dtype != np.uint8:
        img = ensure_bgr(img)
    img = _resize_to_limits(img, opts.max_side, opts.max_pixels)  # sempre retorna nova cópia

    if opts.mode == "none":
        return img

    gray = _to_gray(img)
    if opts.mode == "auto":
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        gray = clahe.apply(gray)
        gray = cv2.bilateralFilter(gray, 5, 30, 30)
        if opts.deskew:
            gray = deskew(gray)
        return np.ascontiguousarray(gray, dtype=np.uint8)

    if opts.mode == "manual":
        gray = cv2.convertScaleAbs(gray, alpha=float(opts.alpha), beta=float(opts.beta))
        if opts.deskew:
            gray = deskew(gray)
        if opts.binarize:
            if opts.threshold is None:
                _, gray = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            else:
                thr = int(min(255, max(0, opts.threshold)))
                _, gray = cv2.threshold(gray, thr, 255, cv2.THRESH_BINARY)
        return np.ascontiguousarray(gray, dtype=np.uint8)

    raise ValueError(f"Modo de pré-processamento inválido: {opts.mode!r}.")


def encode_png(img: np.ndarray) -> bytes:
    """Codifica uma imagem (cinza ou BGR) em PNG."""
    if not isinstance(img, np.ndarray) or img.size == 0:
        raise InvalidImageError("Imagem inválida ou vazia.")
    if img.dtype != np.uint8:
        img = _to_uint8(img)
    ok, buf = cv2.imencode(".png", img)
    if not ok:
        raise InvalidImageError("Não foi possível codificar a imagem em PNG.")
    return buf.tobytes()


# --------------------------------------------------------------------------- formulário

_TRUE = {"1", "true", "on", "yes", "sim", "s", "y", "t"}
_FALSE = {"0", "false", "off", "no", "nao", "não", "n", "f", ""}


def _is_blank(value: Any) -> bool:
    return value is None or (isinstance(value, str) and value.strip() == "")


def _parse_bool(value: Any, default: bool, field: str) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text == "":
        return default
    if text in _TRUE:
        return True
    if text in _FALSE:
        return False
    raise ValueError(f"Valor inválido para '{field}': {value!r}.")


def _parse_float(value: Any, default: float, field: str) -> float:
    if _is_blank(value):
        return default
    try:
        number = (
            float(str(value).strip().replace(",", ".")) if isinstance(value, str) else float(value)
        )
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Valor numérico inválido para '{field}': {value!r}.") from exc
    if not math.isfinite(number):
        raise ValueError(f"Valor numérico inválido para '{field}': {value!r}.")
    return number


def options_from_form(
    mode: Any = None,
    alpha: Any = None,
    beta: Any = None,
    threshold: Any = None,
    binarize: Any = None,
    deskew: Any = None,
) -> PreprocessOptions:
    """Cria `PreprocessOptions` a partir de campos de formulário, validando e limitando faixas."""
    defaults = PreprocessOptions()
    mode_str = defaults.mode if _is_blank(mode) else str(mode).strip().lower()
    if mode_str not in _MODES:
        raise ValueError(
            f"Modo de pré-processamento inválido: {mode!r}. Use 'auto', 'manual' ou 'none'."
        )
    alpha_v = min(3.0, max(0.5, _parse_float(alpha, defaults.alpha, "alpha")))
    beta_v = int(round(min(100.0, max(-100.0, _parse_float(beta, defaults.beta, "beta")))))
    threshold_v: int | None = None
    if not _is_blank(threshold):
        threshold_v = int(round(min(255.0, max(0.0, _parse_float(threshold, 0, "threshold")))))
    return PreprocessOptions(
        mode=mode_str,  # type: ignore[arg-type]
        alpha=alpha_v,
        beta=beta_v,
        threshold=threshold_v,
        binarize=_parse_bool(binarize, defaults.binarize, "binarize"),
        deskew=_parse_bool(deskew, defaults.deskew, "deskew"),
    )
