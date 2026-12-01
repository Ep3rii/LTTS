"""Baixa os modelos do LTTS (EasyOCR + vozes Piper) para `models/`.

Única parte do projeto que acessa a internet. Idempotente: pula arquivos que já
existem e são válidos (use --force para baixar de novo).

Uso (da raiz do projeto):
    python scripts/setup_models.py [--voices all|default|id1,id2] [--skip-ocr] [--skip-tts]
                                   [--force]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ltts import config  # noqa: E402

OCR_MODEL_FILES = ("craft_mlt_25k.pth", "latin_g2.pth")
OCR_SETUP_LANGUAGES = ["pt", "en"]
DOWNLOAD_TIMEOUT_S = 60
DOWNLOAD_RETRIES = 3
CHUNK_SIZE = 256 * 1024
USER_AGENT = "ltts-setup/2.0"


class DownloadError(Exception):
    """Falha ao baixar ou validar um arquivo."""


# --------------------------------------------------------------------------- argumentos


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Interpreta a linha de comando."""
    parser = argparse.ArgumentParser(
        description="Baixa os modelos locais do LTTS (EasyOCR e vozes Piper)."
    )
    parser.add_argument(
        "--voices",
        default="default",
        help="Vozes a baixar: 'all', 'default' (padrão) ou ids separados por vírgula "
        f"(disponíveis: {', '.join(config.VOICES_BY_ID)}).",
    )
    parser.add_argument("--skip-ocr", action="store_true", help="Não baixar modelos do EasyOCR.")
    parser.add_argument("--skip-tts", action="store_true", help="Não baixar vozes do Piper.")
    parser.add_argument(
        "--force", action="store_true", help="Baixar de novo mesmo se os arquivos já existirem."
    )
    return parser.parse_args(argv)


def resolve_voices(selection: str) -> list[config.VoiceSpec]:
    """Converte 'all' | 'default' | 'id1,id2' em uma lista de VoiceSpec."""
    sel = (selection or "").strip()
    if sel.lower() == "all":
        return list(config.VOICES)
    if sel.lower() in ("", "default"):
        return [v for v in config.VOICES if v.default]
    ids = [s.strip() for s in sel.split(",") if s.strip()]
    unknown = [i for i in ids if i not in config.VOICES_BY_ID]
    if unknown:
        raise ValueError(
            f"Voz(es) desconhecida(s): {', '.join(unknown)}. "
            f"Disponíveis: {', '.join(config.VOICES_BY_ID)}."
        )
    seen: dict[str, config.VoiceSpec] = {}
    for i in ids:
        seen.setdefault(i, config.VOICES_BY_ID[i])
    return list(seen.values())


# --------------------------------------------------------------------------- downloads


def _looks_like_html(path: Path) -> bool:
    """True se o arquivo começa como página HTML (proxy, portal cativo, página de erro)."""
    with path.open("rb") as fh:
        head = fh.read(512).lstrip().lower()
    return head.startswith((b"<!doctype", b"<html", b"<?xml", b"<head", b"<body"))


def is_valid_file(path: Path, *, json_file: bool = False) -> bool:
    """Arquivo existe, tem tamanho > 0, não é uma página HTML e (se `json_file`) é JSON válido."""
    try:
        if not path.is_file() or path.stat().st_size <= 0:
            return False
        if json_file:
            with path.open(encoding="utf-8") as fh:
                json.load(fh)
        elif _looks_like_html(path):
            return False
    except (OSError, ValueError):
        return False
    return True


def discard_bad_file(path: Path) -> None:
    """Renomeia um arquivo que não carregou para `<nome>.bad`, para ser baixado de novo."""
    if not path.exists():
        return
    bad = path.with_name(path.name + ".bad")
    try:
        os.replace(path, bad)
        print(f"  {path.name}: inválido, movido para {bad.name} (será baixado de novo).")
    except OSError as exc:
        print(f"  {path.name}: inválido e não foi possível removê-lo ({exc}). Apague-o à mão.")


def _print_progress(name: str, done: int, total: int | None) -> None:
    if total:
        pct = min(100, done * 100 // total)
        msg = f"\r  {name}: {pct:3d}% ({done / 1e6:.1f} de {total / 1e6:.1f} MB)"
    else:
        msg = f"\r  {name}: {done / 1e6:.1f} MB"
    sys.stdout.write(msg)
    sys.stdout.flush()


def _fetch(url: str, part: Path, timeout: float) -> None:
    """Baixa `url` para `part` mostrando o progresso."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp, part.open("wb") as out:
        length = resp.headers.get("Content-Length")
        total = int(length) if length and length.isdigit() else None
        done = 0
        name = part.name.removesuffix(".part")
        while True:
            block = resp.read(CHUNK_SIZE)
            if not block:
                break
            out.write(block)
            done += len(block)
            _print_progress(name, done, total)
        sys.stdout.write("\n")
        if total is not None and done != total:
            raise DownloadError(f"download incompleto ({done} de {total} bytes)")


def download_file(
    url: str,
    dest: Path,
    *,
    force: bool = False,
    json_file: bool = False,
    timeout: float = DOWNLOAD_TIMEOUT_S,
    retries: int = DOWNLOAD_RETRIES,
    fetch: Callable[[str, Path, float], None] | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> bool:
    """Baixa `url` para `dest` (via `.part` + rename atômico).

    Retorna False se o arquivo já existia e era válido (pulado), True se baixou.
    Levanta DownloadError após esgotar as tentativas.
    """
    if not force and is_valid_file(dest, json_file=json_file):
        print(f"  {dest.name}: já existe, pulando.")
        return False
    fetch = fetch or _fetch
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    last_error: Exception | None = None
    for attempt in range(1, max(1, retries) + 1):
        try:
            fetch(url, part, timeout)
            if not is_valid_file(part, json_file=json_file):
                raise DownloadError("arquivo baixado vazio ou inválido")
            os.replace(part, dest)
            return True
        except (OSError, urllib.error.URLError, DownloadError, ValueError) as exc:
            last_error = exc
            part.unlink(missing_ok=True)
            print(f"  Falha ao baixar {dest.name} (tentativa {attempt}/{retries}): {exc}")
            if attempt < retries:
                sleep(2.0 * attempt)
    raise DownloadError(f"não foi possível baixar {dest.name}: {last_error}")


# --------------------------------------------------------------------------- etapas


def setup_tts(
    voices: Sequence[config.VoiceSpec],
    *,
    force: bool = False,
    downloader: Callable[..., bool] = download_file,
) -> list[str]:
    """Baixa as vozes Piper. Retorna a lista de erros (vazia se tudo deu certo)."""
    errors: list[str] = []
    for spec in voices:
        print(f"Voz {spec.name} ({spec.id}):")
        try:
            downloader(spec.config_url, spec.config_path, force=force, json_file=True)
            downloader(spec.onnx_url, spec.onnx_path, force=force)
        except DownloadError as exc:
            errors.append(f"Voz {spec.id}: {exc}")
    return errors


def ocr_models_present(model_dir: Path | None = None) -> bool:
    """True se os arquivos do EasyOCR existem e não estão vazios."""
    model_dir = model_dir or config.EASYOCR_DIR
    return all(is_valid_file(model_dir / name) for name in OCR_MODEL_FILES)


def _make_reader(download_enabled: bool):
    import easyocr

    return easyocr.Reader(
        OCR_SETUP_LANGUAGES,
        gpu=False,
        model_storage_directory=str(config.EASYOCR_DIR),
        user_network_directory=str(config.EASYOCR_DIR / "user_network"),
        download_enabled=download_enabled,
        verbose=False,
    )


def setup_ocr(*, force: bool = False) -> list[str]:
    """Baixa os modelos do EasyOCR (detector CRAFT + reconhecedor latino)."""
    print("Modelos do EasyOCR:")
    if not force and ocr_models_present():
        print("  já existem, pulando.")
        return []
    config.EASYOCR_DIR.mkdir(parents=True, exist_ok=True)
    (config.EASYOCR_DIR / "user_network").mkdir(parents=True, exist_ok=True)
    if force:
        for name in OCR_MODEL_FILES:
            (config.EASYOCR_DIR / name).unlink(missing_ok=True)
    print("  baixando (pode levar alguns minutos)...")
    try:
        _make_reader(download_enabled=True)
    except Exception as exc:
        return [f"EasyOCR: falha ao baixar os modelos: {exc}"]
    if not ocr_models_present():
        return ["EasyOCR: os arquivos do modelo não foram encontrados após o download."]
    print("  ok.")
    return []


def verify_offline(*, check_ocr: bool, voices: Sequence[config.VoiceSpec]) -> list[str]:
    """Carrega os modelos sem rede para confirmar que funcionam."""
    print("Verificação offline:")
    errors: list[str] = []
    if check_ocr:
        try:
            _make_reader(download_enabled=False)
            print("  EasyOCR: ok")
        except ImportError as exc:  # problema de instalação, não dos arquivos do modelo
            errors.append(f"EasyOCR: não foi possível importar easyocr: {exc}")
        except Exception as exc:
            errors.append(f"EasyOCR: não carregou offline: {exc}")
            # Arquivos corrompidos/truncados: descarta para a próxima execução baixar de novo.
            for name in OCR_MODEL_FILES:
                discard_bad_file(config.EASYOCR_DIR / name)
    if voices:
        try:
            from piper import PiperVoice
        except Exception as exc:
            return [*errors, f"Piper: não foi possível importar piper-tts: {exc}"]
        for spec in voices:
            try:
                voice = PiperVoice.load(
                    spec.onnx_path, config_path=spec.config_path, use_cuda=False
                )
                print(f"  Voz {spec.id}: ok ({voice.config.sample_rate} Hz)")
            except Exception as exc:
                errors.append(f"Voz {spec.id}: não carregou offline: {exc}")
                discard_bad_file(spec.onnx_path)
                discard_bad_file(spec.config_path)
    return errors


def main(argv: Sequence[str] | None = None) -> int:
    """Ponto de entrada. Retorna 0 em sucesso, 1 se algo falhou, 2 em argumento inválido."""
    args = parse_args(argv)
    try:
        voices = [] if args.skip_tts else resolve_voices(args.voices)
    except ValueError as exc:
        print(f"Erro: {exc}", file=sys.stderr)
        return 2

    print(f"Pasta de modelos: {config.MODELS_DIR}")
    errors: list[str] = []
    if not args.skip_ocr:
        errors += setup_ocr(force=args.force)
    if voices:
        errors += setup_tts(voices, force=args.force)

    ok_voices = [
        v
        for v in voices
        if is_valid_file(v.onnx_path) and is_valid_file(v.config_path, json_file=True)
    ]
    check_ocr = not args.skip_ocr and ocr_models_present()
    if check_ocr or ok_voices:
        errors += verify_offline(check_ocr=check_ocr, voices=ok_voices)

    print()
    print("Resumo:")
    if not args.skip_ocr:
        print(f"  EasyOCR: {'instalado' if ocr_models_present() else 'AUSENTE'}")
    for v in voices:
        # Reavalia depois da verificação: arquivos que não carregaram foram descartados.
        installed = is_valid_file(v.onnx_path) and is_valid_file(v.config_path, json_file=True)
        print(f"  Voz {v.id}: {'instalada' if installed else 'AUSENTE'}")
    if errors:
        print("\nProblemas encontrados:")
        for err in errors:
            print(f"  - {err}")
        print(
            "\nVerifique sua conexão com a internet e rode o script novamente "
            "(arquivos inválidos já foram descartados; use --force para baixar tudo de novo)."
        )
        return 1
    print("\nTudo pronto! O LTTS agora funciona sem internet.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
