"""Testes de ltts.host_audio com o winsound substituído por um falso (sem tocar som)."""

from __future__ import annotations

import io
import os
import types
import wave

import pytest

from ltts import host_audio


def _wav(seconds: float, rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"\x00\x00" * int(rate * seconds))
    return buf.getvalue()


class FakeWinsound(types.SimpleNamespace):
    SND_FILENAME = 0x20000
    SND_ASYNC = 0x1
    SND_NODEFAULT = 0x2

    def __init__(self) -> None:
        super().__init__()
        self.calls: list[tuple[object, int]] = []

    def PlaySound(self, sound: object, flags: int) -> None:  # noqa: N802 (API do winsound)
        self.calls.append((sound, flags))


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeWinsound:
    ws = FakeWinsound()
    monkeypatch.setattr(host_audio, "_winsound", lambda: ws)
    monkeypatch.setattr(host_audio.sys, "platform", "win32")
    monkeypatch.setattr(host_audio, "_pending", [])
    yield ws
    for path in host_audio._pending:
        if os.path.exists(path):
            os.remove(path)


def test_available_true_on_windows(fake: FakeWinsound) -> None:
    assert host_audio.available()


def test_unavailable_on_other_os(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(host_audio.sys, "platform", "linux")
    assert not host_audio.available()
    with pytest.raises(RuntimeError):
        host_audio.play(_wav(0.1))
    host_audio.stop()  # sem erro


def test_unavailable_without_winsound(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken():
        raise ImportError("sem winsound")

    monkeypatch.setattr(host_audio.sys, "platform", "win32")
    monkeypatch.setattr(host_audio, "_winsound", broken)
    assert not host_audio.available()


def test_wav_duration() -> None:
    assert host_audio.wav_duration(_wav(1.5)) == pytest.approx(1.5)
    assert host_audio.wav_duration(_wav(0.5, rate=22050)) == pytest.approx(0.5, abs=1e-4)
    with pytest.raises(ValueError):
        host_audio.wav_duration(b"nao sou wav")


def test_play_stops_writes_and_plays_async(fake: FakeWinsound) -> None:
    data = _wav(2.0)
    duration = host_audio.play(data)
    assert duration == pytest.approx(2.0)
    assert fake.calls[0] == (None, 0)  # para o som anterior primeiro
    path, flags = fake.calls[1]
    assert isinstance(path, str) and path.endswith(".wav")
    assert flags == fake.SND_FILENAME | fake.SND_ASYNC | fake.SND_NODEFAULT
    with open(path, "rb") as f:
        assert f.read() == data
    assert host_audio._pending == [path]


def test_play_again_deletes_previous_file(fake: FakeWinsound) -> None:
    host_audio.play(_wav(0.2))
    first = fake.calls[1][0]
    host_audio.play(_wav(0.3))
    second = fake.calls[3][0]
    assert fake.calls[2] == (None, 0)
    assert first != second
    assert not os.path.exists(first)  # apagado só depois de parar
    assert os.path.exists(second)
    assert host_audio._pending == [second]


def test_file_in_use_is_kept_for_later(fake: FakeWinsound, monkeypatch: pytest.MonkeyPatch) -> None:
    host_audio.play(_wav(0.2))
    first = fake.calls[1][0]
    real_remove = os.remove

    def remove_locked(path: str) -> None:
        if path == first:
            raise PermissionError("em uso")
        real_remove(path)

    monkeypatch.setattr(host_audio.os, "remove", remove_locked)
    host_audio.play(_wav(0.2))
    second = fake.calls[3][0]
    assert host_audio._pending == [first, second]  # tenta de novo depois
    monkeypatch.setattr(host_audio.os, "remove", real_remove)
    host_audio.stop()
    assert host_audio._pending == []
    assert not os.path.exists(first) and not os.path.exists(second)


def test_stop(fake: FakeWinsound) -> None:
    host_audio.stop()
    assert fake.calls == [(None, 0)]


def test_cleanup_at_exit(fake: FakeWinsound) -> None:
    host_audio.play(_wav(0.2))
    path = fake.calls[1][0]
    host_audio._cleanup()
    assert not os.path.exists(path)
    assert host_audio._pending == []
    assert fake.calls[-1] == (None, 0)


def test_invalid_wav_does_not_play(fake: FakeWinsound) -> None:
    with pytest.raises(ValueError):
        host_audio.play(b"lixo")
    assert fake.calls == []


def test_stop_during_synthesis_cancels_play(fake: FakeWinsound) -> None:
    """Regressão: um "Parar" que chega enquanto a voz é sintetizada não deixa tocar depois."""
    generation = host_audio.begin()  # pedido chegou; síntese em andamento...
    host_audio.stop()  # ...o usuário toca em Parar
    assert host_audio.play(_wav(0.2), generation=generation) is None
    assert fake.calls == [(None, 0)]  # só o stop; nenhum som tocado
    assert host_audio._pending == []


def test_newer_request_cancels_older_one(fake: FakeWinsound) -> None:
    old = host_audio.begin()
    new = host_audio.begin()
    assert host_audio.play(_wav(0.2), generation=old) is None
    assert host_audio.play(_wav(0.3), generation=new) == pytest.approx(0.3)
    assert [c[0] is None for c in fake.calls] == [True, False]


def test_play_without_generation_always_plays(fake: FakeWinsound) -> None:
    host_audio.stop()
    assert host_audio.play(_wav(0.2)) == pytest.approx(0.2)
