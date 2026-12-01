"""Testes do pareamento (token, PIN, sessões e limite de tentativas)."""

from __future__ import annotations

import pytest

from ltts import pairing
from ltts.pairing import PairingLockedError, PairingManager


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def pm(clock: Clock) -> PairingManager:
    return PairingManager(clock=clock)


def _wrong(pin: str) -> str:
    return f"{(int(pin) + 1) % 1_000_000:06d}"


def test_token_and_pin_format(pm: PairingManager) -> None:
    info = pm.info()
    assert isinstance(info["token"], str) and len(info["token"]) >= 30
    assert isinstance(info["pin"], str) and len(info["pin"]) == 6 and info["pin"].isdigit()
    assert info["sessions"] == 0


def test_check_token(pm: PairingManager) -> None:
    token = pm.info()["token"]
    assert pm.check_token(token)
    assert not pm.check_token(token + "x")
    assert not pm.check_token("")
    assert not pm.check_token(None)
    assert not pm.check_token("ç" * 5)


def test_check_pin_ok_and_wrong(pm: PairingManager) -> None:
    pin = pm.info()["pin"]
    assert pm.check_pin(pin, "10.0.0.2")
    assert pm.check_pin(f" {pin[:3]} {pin[3:]} ", "10.0.0.2")  # espaços ignorados
    assert not pm.check_pin(_wrong(pin), "10.0.0.2")
    assert not pm.check_pin("", "10.0.0.2")
    assert not pm.check_pin(None, "10.0.0.2")


def test_sessions_create_validate(pm: PairingManager) -> None:
    sid = pm.create_session()
    assert len(sid) >= 40
    assert pm.validate_session(sid)
    assert not pm.validate_session(sid + "x")
    assert not pm.validate_session("")
    assert not pm.validate_session(None)
    assert pm.info()["sessions"] == 1


def test_session_limit_discards_least_recently_used(pm: PairingManager, clock: Clock) -> None:
    sids = []
    for _ in range(pairing.MAX_SESSIONS):
        sids.append(pm.create_session())
        clock.advance(1)
    assert pm.validate_session(sids[0])  # a 1ª passa a ser a usada mais recentemente
    clock.advance(1)
    newest = pm.create_session()
    assert pm.info()["sessions"] == pairing.MAX_SESSIONS
    assert pm.validate_session(newest)
    assert pm.validate_session(sids[0])
    assert not pm.validate_session(sids[1])  # descartada


def test_session_expires_after_7_days_without_use(pm: PairingManager, clock: Clock) -> None:
    sid = pm.create_session()
    clock.advance(pairing.SESSION_TTL_S - 10)
    assert pm.validate_session(sid)  # uso renova
    clock.advance(pairing.SESSION_TTL_S - 10)
    assert pm.validate_session(sid)
    clock.advance(pairing.SESSION_TTL_S + 1)
    assert not pm.validate_session(sid)
    assert pm.info()["sessions"] == 0


def test_rate_limit_per_ip_with_backoff(pm: PairingManager, clock: Clock) -> None:
    pin = pm.info()["pin"]
    bad = _wrong(pin)
    for _ in range(pairing.MAX_FAILURES_PER_IP - 1):
        assert not pm.check_pin(bad, "10.0.0.5")
    with pytest.raises(PairingLockedError) as exc:
        pm.check_pin(bad, "10.0.0.5")
    assert exc.value.seconds == 60
    # bloqueado: nem o PIN certo passa
    with pytest.raises(PairingLockedError) as exc:
        pm.check_pin(pin, "10.0.0.5")
    assert 0 < exc.value.seconds <= 60
    # outro IP não é afetado
    assert pm.check_pin(pin, "10.0.0.6")

    clock.advance(61)
    for _ in range(pairing.MAX_FAILURES_PER_IP - 1):
        assert not pm.check_pin(bad, "10.0.0.5")
    with pytest.raises(PairingLockedError) as exc:
        pm.check_pin(bad, "10.0.0.5")
    assert exc.value.seconds == 120  # dobra

    clock.advance(121)
    assert pm.check_pin(pin, "10.0.0.5")  # sucesso zera o histórico do IP
    for _ in range(pairing.MAX_FAILURES_PER_IP - 1):
        assert not pm.check_pin(bad, "10.0.0.5")
    with pytest.raises(PairingLockedError) as exc:
        pm.check_pin(bad, "10.0.0.5")
    assert exc.value.seconds == 60


def test_backoff_caps_at_one_hour(pm: PairingManager, clock: Clock) -> None:
    bad = _wrong(pm.info()["pin"])
    last = 0
    for _ in range(10):
        for _ in range(pairing.MAX_FAILURES_PER_IP - 1):
            pm.check_pin(bad, "10.0.0.7")
        with pytest.raises(PairingLockedError) as exc:
            pm.check_pin(bad, "10.0.0.7")
        last = exc.value.seconds
        clock.advance(last + 1)
    assert last == pairing.LOCK_MAX_S


def test_global_rotation_after_30_errors(
    clock: Clock, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    pins = iter(["111111", "222222"])
    monkeypatch.setattr(pairing, "_new_pin", lambda: next(pins))
    pm = PairingManager(clock=clock)
    token = pm.info()["token"]
    sid = pm.create_session()
    # 29 erros de IPs diferentes (cada um abaixo do limite por IP): ainda não gira
    for i in range(pairing.GLOBAL_MAX_FAILURES - 1):
        assert not pm.check_pin("000000", f"10.0.1.{i}")
    assert pm.info()["pin"] == "111111"
    with pytest.raises(PairingLockedError) as exc:  # 30º erro: gira o PIN e suspende
        pm.check_pin("000000", "10.0.1.200")
    assert exc.value.seconds == pairing.LOCK_BASE_S
    assert pm.info()["pin"] == "222222"
    clock.advance(pairing.LOCK_BASE_S + 1)
    assert not pm.check_pin("111111", "10.0.2.1")
    assert pm.check_pin("222222", "10.0.2.2")
    assert pm.info()["token"] == token  # o QR continua valendo
    assert pm.validate_session(sid)  # sessões não são revogadas
    err = capsys.readouterr().err
    assert "PIN" in err and "222222" in err


def test_global_limit_throttles_every_ip(clock: Clock, monkeypatch: pytest.MonkeyPatch) -> None:
    """Regressão: trocar de IP a cada 4 erros não permite continuar chutando o PIN."""
    pins = iter(["111111", "222222", "333333", "444444"])
    monkeypatch.setattr(pairing, "_new_pin", lambda: next(pins))
    pm = PairingManager(clock=clock)
    for i in range(pairing.GLOBAL_MAX_FAILURES - 1):
        pm.check_pin("000000", f"10.0.5.{i}")
    with pytest.raises(PairingLockedError):
        pm.check_pin("000000", "10.0.6.1")
    # Suspenso para TODOS os IPs, inclusive novos e inclusive com o PIN certo.
    for ip in ("10.0.6.2", "10.0.6.3", "192.168.1.9"):
        with pytest.raises(PairingLockedError) as exc:
            pm.check_pin("222222", ip)
        assert 0 < exc.value.seconds <= pairing.LOCK_BASE_S
    clock.advance(pairing.LOCK_BASE_S + 1)
    # Segunda vez na sequência: a suspensão dobra.
    for i in range(pairing.GLOBAL_MAX_FAILURES - 1):
        pm.check_pin("000000", f"10.0.7.{i}")
    with pytest.raises(PairingLockedError) as exc:
        pm.check_pin("000000", "10.0.8.1")
    assert exc.value.seconds == 2 * pairing.LOCK_BASE_S
    pm.reset()  # "Gerar novo PIN/QR" no PC libera na hora
    assert pm.check_pin(pm.info()["pin"], "10.0.8.2")


def test_ip_table_never_forgets_an_active_lock(
    clock: Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regressão: encher a tabela de IPs não apaga o bloqueio de um IP."""
    monkeypatch.setattr(pairing, "MAX_IP_STATES", 50)
    monkeypatch.setattr(pairing, "GLOBAL_MAX_FAILURES", 10**9)  # isola o limite por IP
    pm = PairingManager(clock=clock)
    bad = _wrong(pm.info()["pin"])
    for _ in range(pairing.MAX_FAILURES_PER_IP - 1):
        pm.check_pin(bad, "10.0.0.1")
    with pytest.raises(PairingLockedError):
        pm.check_pin(bad, "10.0.0.1")
    for i in range(200):  # muitos IPs diferentes, um erro cada
        clock.advance(0.01)
        pm.check_pin(bad, f"10.1.{i // 250}.{i % 250}")
    with pytest.raises(PairingLockedError):
        pm.check_pin(bad, "10.0.0.1")
    assert len(pm._ips) <= 50


def test_ip_table_full_of_locked_ips_refuses_new_ips(
    clock: Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pairing, "MAX_IP_STATES", 3)
    monkeypatch.setattr(pairing, "GLOBAL_MAX_FAILURES", 10**9)
    pm = PairingManager(clock=clock)
    bad = _wrong(pm.info()["pin"])
    for ip in ("10.0.0.1", "10.0.0.2", "10.0.0.3"):
        for _ in range(pairing.MAX_FAILURES_PER_IP - 1):
            pm.check_pin(bad, ip)
        with pytest.raises(PairingLockedError):
            pm.check_pin(bad, ip)
    with pytest.raises(PairingLockedError):
        pm.check_pin(bad, "10.0.0.4")
    assert set(pm._ips) == {"10.0.0.1", "10.0.0.2", "10.0.0.3"}
    clock.advance(pairing.LOCK_BASE_S + 1)  # bloqueios venceram: IP novo volta a ser aceito
    assert not pm.check_pin(bad, "10.0.0.4")


def test_cookie_refresh_due_once_a_day(pm: PairingManager, clock: Clock) -> None:
    sid = pm.create_session()
    assert not pm.cookie_refresh_due(sid)  # acabou de receber o cookie
    clock.advance(pairing.COOKIE_REFRESH_S + 1)
    assert pm.cookie_refresh_due(sid)
    assert not pm.cookie_refresh_due(sid)  # anotado: só de novo no dia seguinte
    assert not pm.cookie_refresh_due("inexistente")
    assert not pm.cookie_refresh_due(None)


def test_global_window_is_10_minutes(pm: PairingManager, clock: Clock) -> None:
    pin = pm.info()["pin"]
    bad = _wrong(pin)
    for i in range(pairing.GLOBAL_MAX_FAILURES - 1):
        pm.check_pin(bad, f"10.0.3.{i}")
    clock.advance(pairing.GLOBAL_WINDOW_S + 1)
    pm.check_pin(bad, "10.0.4.1")
    assert pm.info()["pin"] == pin  # erros antigos saíram da janela


def test_reset_revokes_everything(pm: PairingManager) -> None:
    old = pm.info()
    sid = pm.create_session()
    pm.reset()
    new = pm.info()
    assert new["token"] != old["token"]
    assert not pm.check_token(old["token"])
    assert pm.check_token(new["token"])
    assert not pm.validate_session(sid)
    assert new["sessions"] == 0


def test_singleton() -> None:
    assert pairing.get_pairing() is pairing.get_pairing()
