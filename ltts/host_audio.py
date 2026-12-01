"""Toca áudio WAV nos alto-falantes do PC (Windows, via `winsound` da biblioteca padrão).

Usado no modo celular quando o usuário escolhe "Tocar em: Computador". Verificado no
Windows 11: `PlaySound(arquivo, SND_FILENAME | SND_ASYNC | SND_NODEFAULT)` retorna na hora e
toca em segundo plano; `PlaySound(None, 0)` interrompe. O `winsound` não toca da memória em
modo assíncrono, por isso o WAV vai para um arquivo temporário.
"""

from __future__ import annotations

import atexit
import contextlib
import io
import os
import sys
import tempfile
import threading
import wave
from types import ModuleType

_lock = threading.Lock()
_pending: list[str] = []
"""Temporários ainda não apagados (o atual e os que estavam em uso na hora de apagar)."""
_generation = 0
"""Muda a cada `stop()` e a cada novo pedido (`begin()`): invalida sínteses em andamento."""


def _winsound() -> ModuleType:
    """Importa o winsound (só existe no Windows). Substituído nos testes."""
    import winsound

    return winsound


def available() -> bool:
    """True se dá para tocar áudio no PC (Windows com winsound)."""
    if sys.platform != "win32":
        return False
    try:
        _winsound()
    except ImportError:
        return False
    return True


def wav_duration(wav: bytes) -> float:
    """Duração em segundos (nframes / framerate). ValueError se não for um WAV válido."""
    try:
        with wave.open(io.BytesIO(wav), "rb") as w:
            frames, rate = w.getnframes(), w.getframerate()
    except (wave.Error, EOFError) as exc:
        raise ValueError("Áudio WAV inválido.") from exc
    return frames / rate if rate else 0.0


def _delete_pending(keep: str | None = None) -> None:
    """Apaga os temporários antigos; os que ainda estiverem em uso ficam para depois."""
    remaining: list[str] = []
    for path in _pending:
        if path == keep:
            remaining.append(path)
            continue
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        except OSError:  # PermissionError: ainda aberto pelo sistema de som
            remaining.append(path)
    _pending[:] = remaining


def current_generation() -> int:
    """Geração atual (para conferir depois se houve um stop/novo pedido no meio)."""
    with _lock:
        return _generation


def begin() -> int:
    """Registra um novo pedido de fala e devolve a geração dele.

    Chamar ANTES de sintetizar: um pedido mais novo ou um `stop()` que chegue durante a
    síntese invalidam este, e `play(..., generation=...)` não toca nada.
    """
    global _generation
    with _lock:
        _generation += 1
        return _generation


def play(wav: bytes, generation: int | None = None) -> float | None:
    """Para o som atual e toca `wav` nos alto-falantes do PC. Retorna a duração em s.

    Com `generation` (de `begin()`), devolve None sem tocar se houve um `stop()` ou outro
    pedido depois dele — o "Parar" do usuário vale mesmo durante a síntese.
    """
    if not available():
        raise RuntimeError("Tocar áudio no computador só é possível no Windows.")
    duration = wav_duration(wav)
    ws = _winsound()
    with _lock:
        if generation is not None and generation != _generation:
            return None
        ws.PlaySound(None, 0)
        _delete_pending()
        fd, path = tempfile.mkstemp(prefix="ltts-host-", suffix=".wav")
        _pending.append(path)
        with os.fdopen(fd, "wb") as f:
            f.write(wav)
        ws.PlaySound(path, ws.SND_FILENAME | ws.SND_ASYNC | ws.SND_NODEFAULT)
    return duration


def stop() -> None:
    """Interrompe o som que estiver tocando no PC (sem erro se nada estiver tocando).

    Também cancela os pedidos cuja síntese ainda está em andamento.
    """
    global _generation
    if not available():
        return
    ws = _winsound()
    with _lock:
        _generation += 1
        ws.PlaySound(None, 0)
        _delete_pending()


@atexit.register
def _cleanup() -> None:
    if not _pending:
        return
    with contextlib.suppress(Exception):
        stop()
    with _lock:
        _delete_pending()
