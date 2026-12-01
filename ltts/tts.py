"""Síntese de voz local com Piper TTS (ONNX, CPU).

O `piper` é importado sob demanda (na primeira síntese) para manter o import leve.
"""

from __future__ import annotations

import io
import re
import threading
import wave
from dataclasses import asdict, dataclass
from typing import Any

from ltts import config
from ltts.errors import ModelsMissingError, VoiceNotFoundError

MIN_SPEED = 0.5
MAX_SPEED = 2.0
SILENCE_BETWEEN_CHUNKS_S = 0.15

# Fim de frase: pontuação final (com aspas/parênteses de fechamento opcionais) + espaço.
_SENTENCE_END = re.compile(r"(?<=[.!?…;:])\s+|(?<=[.!?…;:][\"'”’)\]])\s+")


@dataclass
class VoiceInfo:
    """Voz do catálogo e se os arquivos estão presentes em models/piper."""

    id: str
    lang: str
    locale: str
    name: str
    quality: str
    available: bool

    def to_dict(self) -> dict:
        return asdict(self)


def _is_available(spec: config.VoiceSpec) -> bool:
    return spec.onnx_path.is_file() and spec.config_path.is_file()


def list_voices() -> list[VoiceInfo]:
    """Lista o catálogo de vozes, marcando as que estão instaladas."""
    return [
        VoiceInfo(
            id=v.id,
            lang=v.lang,
            locale=v.locale,
            name=v.name,
            quality=v.quality,
            available=_is_available(v),
        )
        for v in config.VOICES
    ]


def available_voice_ids() -> list[str]:
    """IDs das vozes com arquivos .onnx e .onnx.json presentes."""
    return [v.id for v in config.VOICES if _is_available(v)]


def _split_words(sentence: str, max_chars: int) -> list[str]:
    """Quebra uma frase longa por palavras (uma palavra maior que o limite fica inteira)."""
    parts: list[str] = []
    current = ""
    for word in sentence.split():
        if not current:
            current = word
        elif len(current) + 1 + len(word) <= max_chars:
            current += " " + word
        else:
            parts.append(current)
            current = word
    if current:
        parts.append(current)
    return parts


def split_text(text: str, max_chars: int = 400) -> list[str]:
    """Divide o texto em pedaços de até `max_chars`, por frases/linhas, sem cortar palavras."""
    if max_chars < 1:
        raise ValueError("max_chars deve ser positivo.")
    sentences: list[str] = []
    for line in (text or "").splitlines():
        for piece in _SENTENCE_END.split(line):
            piece = " ".join(piece.split())
            if piece:
                sentences.extend(_split_words(piece, max_chars))

    chunks: list[str] = []
    current = ""
    for sentence in sentences:
        if not current:
            current = sentence
        elif len(current) + 1 + len(sentence) <= max_chars:
            current += " " + sentence
        else:
            chunks.append(current)
            current = sentence
    if current:
        chunks.append(current)
    return chunks


def clamp_speed(speed: float) -> float:
    """Limita a velocidade a 0.5–2.0 (valores inválidos viram 1.0)."""
    try:
        value = float(speed)
    except (TypeError, ValueError):
        return 1.0
    if value != value:  # NaN
        return 1.0
    return max(MIN_SPEED, min(MAX_SPEED, value))


class TtsEngine:
    """Motor de síntese com cache de `PiperVoice` por id de voz (thread-safe)."""

    def __init__(self) -> None:
        self._voices: dict[str, Any] = {}
        self._lock = threading.Lock()

    def _get_voice(self, voice_id: str) -> Any:
        """Carrega (ou devolve do cache) a voz. Chamar com o lock adquirido."""
        voice = self._voices.get(voice_id)
        if voice is not None:
            return voice
        spec = config.VOICES_BY_ID.get(voice_id)
        if spec is None:
            raise VoiceNotFoundError(f"Voz desconhecida: {voice_id!r}.")
        if not _is_available(spec):
            raise ModelsMissingError(
                f"A voz {spec.name} não está instalada. "
                "Rode install.bat ou 'python scripts/setup_models.py'."
            )
        from piper import PiperVoice

        try:
            voice = PiperVoice.load(spec.onnx_path, config_path=spec.config_path, use_cuda=False)
        except Exception as exc:  # arquivo corrompido/incompleto
            raise ModelsMissingError(
                f"Não foi possível carregar a voz {spec.name} (arquivo corrompido?). "
                "Rode 'python scripts/setup_models.py --force'."
            ) from exc
        self._voices[voice_id] = voice
        return voice

    def synthesize(
        self, text: str, voice_id: str = config.DEFAULT_VOICE_ID, speed: float = 1.0
    ) -> bytes:
        """Sintetiza `text` e devolve um WAV completo (PCM 16-bit mono)."""
        if voice_id not in config.VOICES_BY_ID:
            raise VoiceNotFoundError(f"Voz desconhecida: {voice_id!r}.")
        chunks = split_text(text or "")
        if not chunks:
            raise ValueError("Texto vazio: nada para falar.")

        from piper import SynthesisConfig

        syn_config = SynthesisConfig(length_scale=1.0 / clamp_speed(speed))

        with self._lock:
            voice = self._get_voice(voice_id)
            sample_rate = int(voice.config.sample_rate)
            sample_width = 2
            channels = 1
            pcm = bytearray()
            for i, chunk in enumerate(chunks):
                piece = bytearray()
                for audio in voice.synthesize(chunk, syn_config=syn_config):
                    sample_rate = int(audio.sample_rate)
                    sample_width = int(audio.sample_width)
                    channels = int(audio.sample_channels)
                    piece += audio.audio_int16_bytes
                if not piece:
                    continue
                if pcm and i > 0:
                    n_silence = int(sample_rate * SILENCE_BETWEEN_CHUNKS_S)
                    pcm += b"\x00" * (n_silence * sample_width * channels)
                pcm += piece

        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            wav.setnchannels(channels)
            wav.setsampwidth(sample_width)
            wav.setframerate(sample_rate)
            wav.writeframes(bytes(pcm))
        return buf.getvalue()


_engine: TtsEngine | None = None
_engine_lock = threading.Lock()


def get_tts() -> TtsEngine:
    """Singleton do motor de TTS."""
    global _engine
    if _engine is None:
        with _engine_lock:
            if _engine is None:
                _engine = TtsEngine()
    return _engine
