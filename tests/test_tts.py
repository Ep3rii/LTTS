"""Testes de ltts.tts."""

from __future__ import annotations

import io
import wave

import pytest

from ltts import config, tts
from ltts.errors import ModelsMissingError, VoiceNotFoundError

# --------------------------------------------------------------------------- split_text


def test_split_text_empty() -> None:
    assert tts.split_text("") == []
    assert tts.split_text("   \n\n  \t ") == []


def test_split_text_short_kept_whole() -> None:
    assert tts.split_text("Olá mundo.") == ["Olá mundo."]


def test_split_text_respects_limit_and_words() -> None:
    words = [f"palavra{i}" for i in range(200)]
    text = " ".join(words)
    chunks = tts.split_text(text, max_chars=50)
    assert len(chunks) > 1
    assert all(len(c) <= 50 for c in chunks)
    # Nenhuma palavra foi cortada e a ordem é preservada.
    assert " ".join(chunks).split() == words


def test_split_text_prefers_sentence_boundaries() -> None:
    text = "Primeira frase aqui. Segunda frase aqui! Terceira frase aqui?"
    chunks = tts.split_text(text, max_chars=25)
    assert chunks == ["Primeira frase aqui.", "Segunda frase aqui!", "Terceira frase aqui?"]


def test_split_text_joins_small_sentences() -> None:
    assert tts.split_text("Oi. Tudo bem? Sim.", max_chars=400) == ["Oi. Tudo bem? Sim."]


def test_split_text_lines_and_blank_lines() -> None:
    text = "Linha um\n\n\nLinha dois\n   \nLinha três"
    chunks = tts.split_text(text, max_chars=12)
    assert chunks == ["Linha um", "Linha dois", "Linha três"]


def test_split_text_long_word_not_cut() -> None:
    word = "a" * 30
    assert tts.split_text(f"oi {word} tchau", max_chars=10) == ["oi", word, "tchau"]


def test_split_text_keeps_closing_quote() -> None:
    chunks = tts.split_text('Ele disse "sim." Depois saiu.', max_chars=16)
    assert chunks == ['Ele disse "sim."', "Depois saiu."]


def test_split_text_invalid_max() -> None:
    with pytest.raises(ValueError):
        tts.split_text("abc", max_chars=0)


# --------------------------------------------------------------------------- vozes


@pytest.fixture
def piper_tmp(tmp_path, monkeypatch):
    """Aponta config.PIPER_DIR para uma pasta temporária vazia."""
    monkeypatch.setattr(config, "PIPER_DIR", tmp_path)
    return tmp_path


def _install_fake_voice(spec: config.VoiceSpec) -> None:
    spec.onnx_path.write_bytes(b"fake")
    spec.config_path.write_text("{}", encoding="utf-8")


def test_list_voices_none_available(piper_tmp) -> None:
    voices = tts.list_voices()
    assert [v.id for v in voices] == [v.id for v in config.VOICES]
    assert not any(v.available for v in voices)
    assert tts.available_voice_ids() == []


def test_list_voices_partial(piper_tmp) -> None:
    spec = config.VOICES_BY_ID[config.DEFAULT_VOICE_ID]
    _install_fake_voice(spec)
    # Só o .onnx não basta.
    other = next(v for v in config.VOICES if v.id != spec.id)
    other.onnx_path.write_bytes(b"fake")

    assert tts.available_voice_ids() == [spec.id]
    by_id = {v.id: v for v in tts.list_voices()}
    assert by_id[spec.id].available is True
    assert by_id[other.id].available is False


def test_voice_info_to_dict(piper_tmp) -> None:
    d = tts.list_voices()[0].to_dict()
    assert set(d) == {"id", "lang", "locale", "name", "quality", "available"}
    assert d["id"] == config.VOICES[0].id


# --------------------------------------------------------------------------- engine (sem modelos)


def test_unknown_voice_raises() -> None:
    with pytest.raises(VoiceNotFoundError):
        tts.TtsEngine().synthesize("Olá", voice_id="xx_XX-inexistente-low")


def test_empty_text_raises() -> None:
    engine = tts.TtsEngine()
    with pytest.raises(ValueError):
        engine.synthesize("")
    with pytest.raises(ValueError):
        engine.synthesize("   \n ")


def test_missing_voice_files_raise_models_missing(piper_tmp) -> None:
    with pytest.raises(ModelsMissingError):
        tts.TtsEngine().synthesize("Olá", voice_id=config.DEFAULT_VOICE_ID)


@pytest.mark.parametrize(
    ("speed", "expected"),
    [
        (0.1, 0.5),
        (0.5, 0.5),
        (1.0, 1.0),
        (1.7, 1.7),
        (2.0, 2.0),
        (9.0, 2.0),
        (float("nan"), 1.0),
        ("abc", 1.0),
        (None, 1.0),
    ],
)
def test_clamp_speed(speed, expected) -> None:
    assert tts.clamp_speed(speed) == pytest.approx(expected)


class _FakeChunk:
    def __init__(self, n_samples: int) -> None:
        self.sample_rate = 16000
        self.sample_width = 2
        self.sample_channels = 1
        self.audio_int16_bytes = b"\x01\x00" * n_samples


class _FakeVoice:
    class config:  # noqa: N801 - imita voice.config.sample_rate
        sample_rate = 16000

    def __init__(self) -> None:
        self.calls: list[tuple[str, float]] = []

    def synthesize(self, text, syn_config=None):
        self.calls.append((text, syn_config.length_scale))
        yield _FakeChunk(100)


def test_speed_clamped_into_length_scale_and_chunks_joined() -> None:
    engine = tts.TtsEngine()
    fake = _FakeVoice()
    engine._voices[config.DEFAULT_VOICE_ID] = fake

    wav_bytes = engine.synthesize("Uma frase.", speed=10.0)
    assert fake.calls[-1][1] == pytest.approx(1 / 2.0)
    engine.synthesize("Uma frase.", speed=0.01)
    assert fake.calls[-1][1] == pytest.approx(1 / 0.5)

    with wave.open(io.BytesIO(wav_bytes)) as w:
        assert w.getframerate() == 16000
        assert w.getnframes() == 100

    # Texto longo -> vários pedaços, com 150 ms de silêncio entre eles.
    fake.calls.clear()
    long_text = " ".join(["Esta é uma frase de teste razoavelmente longa."] * 30)
    wav_bytes = engine.synthesize(long_text)
    n = len(fake.calls)
    assert n > 1
    with wave.open(io.BytesIO(wav_bytes)) as w:
        assert w.getnframes() == n * 100 + (n - 1) * int(16000 * 0.15)


def test_get_tts_singleton() -> None:
    assert tts.get_tts() is tts.get_tts()


# --------------------------------------------------------------------------- com modelo real


def _wav_info(data: bytes) -> tuple[int, int, int, int]:
    assert data[:4] == b"RIFF" and data[8:12] == b"WAVE"
    with wave.open(io.BytesIO(data)) as w:
        return w.getframerate(), w.getnframes(), w.getnchannels(), w.getsampwidth()


@pytest.mark.models
def test_synthesize_real_voice(require_tts_voice: str) -> None:
    engine = tts.TtsEngine()
    data = engine.synthesize("Olá mundo", voice_id=require_tts_voice)
    rate, frames, channels, width = _wav_info(data)
    with open(config.VOICES_BY_ID[require_tts_voice].config_path, encoding="utf-8") as fh:
        import json

        expected_rate = json.load(fh)["audio"]["sample_rate"]
    assert rate == expected_rate
    assert frames > 0
    assert channels == 1 and width == 2


@pytest.mark.models
def test_speed_changes_duration(require_tts_voice: str) -> None:
    engine = tts.TtsEngine()
    text = "Olá mundo, este é um teste de velocidade da voz."
    _, fast, _, _ = _wav_info(engine.synthesize(text, voice_id=require_tts_voice, speed=2.0))
    _, slow, _, _ = _wav_info(engine.synthesize(text, voice_id=require_tts_voice, speed=0.5))
    assert fast < slow
