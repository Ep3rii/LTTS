"""Testes do `python -m ltts` com o modo celular (--lan). Nenhum teste abre portas."""

from __future__ import annotations

import asyncio
import signal
import sys
import types
from pathlib import Path

import pytest
import uvicorn

import ltts.api  # importado antes: o app de teste não depende do env que o main define
from ltts import __main__ as main_mod
from ltts import config, net, pairing


@pytest.fixture(autouse=True)
def isolated_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Variáveis e config que o main altera voltam ao normal depois de cada teste."""
    for name in ("LTTS_LAN", "LTTS_LAN_PORT", "LTTS_ALLOW_REMOTE"):
        monkeypatch.setenv(name, "0")
    monkeypatch.setattr(config, "LAN_PORT", config.LAN_PORT)
    monkeypatch.setattr(config, "CERT_DIR", tmp_path / "certs")
    monkeypatch.setattr(main_mod, "port_in_use", lambda host, port: False)
    monkeypatch.setattr(main_mod, "warn_missing_models", lambda: None)


@pytest.fixture
def fake_pairing(monkeypatch: pytest.MonkeyPatch) -> None:
    info = {"token": "tok-EN_123", "pin": "123456", "sessions": 0}
    manager = types.SimpleNamespace(info=lambda: dict(info))
    monkeypatch.setattr(pairing, "get_pairing", lambda: manager)


@pytest.fixture
def served(monkeypatch: pytest.MonkeyPatch) -> list:
    """Substitui uvicorn.Server.serve: registra os servidores em vez de abrir portas."""
    servers: list = []

    async def fake_serve(self, sockets=None):
        servers.append(self)
        self.env_lan = main_mod.os.environ.get("LTTS_LAN")

    monkeypatch.setattr(uvicorn.Server, "serve", fake_serve)
    return servers


# --------------------------------------------------------------------------- argumentos


def test_parser_defaults() -> None:
    args = main_mod.build_parser().parse_args([])
    assert args.lan is False
    assert args.lan_port == config.LAN_PORT
    args = main_mod.build_parser().parse_args(["--lan", "--lan-port", "9443"])
    assert args.lan is True and args.lan_port == 9443


def test_lan_with_reload_is_refused(capsys: pytest.CaptureFixture[str]) -> None:
    assert main_mod.main(["--lan", "--reload", "--no-browser"]) == 2
    assert "--reload" in capsys.readouterr().err


@pytest.mark.parametrize("port", ["0", "70000"])
def test_invalid_lan_port(port: str) -> None:
    assert main_mod.main(["--lan", "--lan-port", port, "--no-browser"]) == 2


def test_same_ports_refused() -> None:
    assert main_mod.main(["--lan", "--port", "9000", "--lan-port", "9000", "--no-browser"]) == 2


def test_lan_port_in_use(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    checked: list[tuple[str, int]] = []

    def in_use(host: str, port: int) -> bool:
        checked.append((host, port))
        return port == 9443

    monkeypatch.setattr(main_mod, "port_in_use", in_use)
    assert main_mod.main(["--lan", "--lan-port", "9443", "--no-browser"]) == 1
    assert ("0.0.0.0", 9443) in checked
    assert "9443" in capsys.readouterr().err


def test_http_port_in_use_with_lan(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(main_mod, "port_in_use", lambda host, port: port == 8000)
    assert main_mod.main(["--lan", "--port", "8000", "--no-browser"]) == 1


def test_remote_host_still_refused_with_lan() -> None:
    assert main_mod.main(["--lan", "--host", "0.0.0.0", "--no-browser"]) == 2


# --------------------------------------------------------------------------- modo LAN


def test_main_lan_builds_two_servers(
    monkeypatch: pytest.MonkeyPatch,
    served: list,
    fake_pairing: None,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(net, "local_ipv4_addresses", lambda: ["192.168.1.50", "10.0.0.2"])
    rc = main_mod.main(["--lan", "--port", "18000", "--lan-port", "18443", "--no-browser"])
    assert rc == 0

    app = ltts.api.app
    assert len(served) == 2
    http, https = (s.config for s in served)
    assert (http.host, http.port) == ("127.0.0.1", 18000)
    assert http.ssl_certfile is None
    assert (https.host, https.port) == ("0.0.0.0", 18443)
    assert Path(https.ssl_certfile) == config.CERT_DIR / "cert.pem"
    assert Path(https.ssl_keyfile) == config.CERT_DIR / "key.pem"
    assert (config.CERT_DIR / "ltts-local.crt").is_file()
    for cfg in (http, https):
        assert cfg.app is app  # a mesma instância nos dois
        assert cfg.proxy_headers is False

    assert all(s.env_lan == "1" for s in served)
    assert main_mod.os.environ["LTTS_LAN_PORT"] == "18443"
    assert config.LAN_PORT == 18443

    out = capsys.readouterr().out
    assert "https://192.168.1.50:18443/pair?token=tok-EN_123" in out
    assert "https://10.0.0.2:18443/pair?token=tok-EN_123" in out
    assert "123456" in out
    assert "http://127.0.0.1:18000/" in out
    assert "netsh advfirewall firewall add rule" in out and "localport=18443" in out

    # O certificado cobre os IPs encontrados.
    from cryptography import x509

    cert = x509.load_pem_x509_certificate(Path(https.ssl_certfile).read_bytes())
    san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert {"192.168.1.50", "10.0.0.2"} <= {
        str(i) for i in san.get_values_for_type(x509.IPAddress)
    }


def test_main_lan_without_ip_runs_loopback_only(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(net, "local_ipv4_addresses", lambda: [])
    calls: list = []
    monkeypatch.setattr(uvicorn, "run", lambda *a, **kw: calls.append((a, kw)))
    assert main_mod.main(["--lan", "--no-browser"]) == 0
    assert calls[0][0] == ("ltts.api:app",)
    assert calls[0][1]["host"] == "127.0.0.1"
    assert main_mod.os.environ["LTTS_LAN"] == "0"
    assert "nenhum endereço de rede local" in capsys.readouterr().err
    assert not config.CERT_DIR.exists()


def test_main_lan_certificate_error(monkeypatch: pytest.MonkeyPatch, served: list) -> None:
    monkeypatch.setattr(net, "local_ipv4_addresses", lambda: ["192.168.1.50"])

    def fail(*a):
        raise PermissionError("acesso negado")

    monkeypatch.setattr(net, "ensure_certificate", fail)
    assert main_mod.main(["--lan", "--no-browser"]) == 1
    assert served == []


def test_main_without_lan_unchanged(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list = []
    monkeypatch.setattr(uvicorn, "run", lambda *a, **kw: calls.append((a, kw)))
    assert main_mod.main(["--no-browser"]) == 0
    (args, kwargs) = calls[0]
    assert args == ("ltts.api:app",)
    assert kwargs["host"] == "127.0.0.1" and kwargs["port"] == config.PORT
    assert kwargs["proxy_headers"] is False  # X-Forwarded-For não faz o PC parecer remoto
    assert main_mod.os.environ["LTTS_LAN"] == "0"
    assert not config.CERT_DIR.exists()


def test_pairing_unavailable_falls_back_to_plain_url(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def broken():
        raise RuntimeError("quebrado")

    monkeypatch.setattr(pairing, "get_pairing", broken)
    main_mod.print_lan_banner("127.0.0.1", 8000, 8443, ["192.168.0.2"])
    out = capsys.readouterr().out
    assert "https://192.168.0.2:8443/pair" in out
    assert "token=" not in out


# --------------------------------------------------------------------------- servidores


class _LoopServer:
    """Imita um uvicorn.Server: roda até should_exit."""

    def __init__(self, on_start=None) -> None:
        self.should_exit = False
        self.force_exit = False
        self.on_start = on_start

    async def serve(self) -> None:
        if self.on_start:
            self.on_start()
        for _ in range(500):
            if self.should_exit:
                return
            await asyncio.sleep(0.01)
        raise AssertionError("o servidor não foi encerrado")


def test_ctrl_c_stops_both_servers() -> None:
    previous = signal.getsignal(signal.SIGINT)
    a = _LoopServer(on_start=lambda: signal.raise_signal(signal.SIGINT))
    b = _LoopServer()
    main_mod.run_servers([a, b])
    assert a.should_exit and b.should_exit
    assert signal.getsignal(signal.SIGINT) is previous  # handler restaurado


def test_one_server_failing_stops_the_other() -> None:
    class Failing(_LoopServer):
        async def serve(self) -> None:
            raise OSError("porta ocupada")

    other = _LoopServer()
    with pytest.raises(OSError):
        main_mod.run_servers([Failing(), other])
    assert other.should_exit


def test_bind_failure_is_reported_and_other_server_stops() -> None:
    """Regressão: sys.exit do uvicorn (porta ocupada) não atravessa o gather."""

    class BindFails(_LoopServer):
        config = types.SimpleNamespace(port=18443)

        async def serve(self) -> None:
            await asyncio.sleep(0.02)
            sys.exit(3)

    failing, other = BindFails(), _LoopServer()
    assert main_mod.run_servers([failing, other]) == [failing]
    assert other.should_exit


def test_main_lan_bind_failure_returns_1(
    monkeypatch: pytest.MonkeyPatch,
    fake_pairing: None,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(net, "local_ipv4_addresses", lambda: ["192.168.1.50"])

    async def fail_https(self) -> None:
        if self.config.ssl_certfile:
            sys.exit(3)
        while not self.should_exit:
            await asyncio.sleep(0.01)

    monkeypatch.setattr(uvicorn.Server, "serve", fail_https)
    rc = main_mod.main(["--lan", "--port", "18000", "--lan-port", "18443", "--no-browser"])
    assert rc == 1
    assert "Não foi possível abrir a porta 18443" in capsys.readouterr().err


def test_lan_server_does_not_capture_signals() -> None:
    server = main_mod.make_server(uvicorn.Config(app=lambda *a: None))
    assert isinstance(server, uvicorn.Server)
    previous = signal.getsignal(signal.SIGINT)
    with server.capture_signals():
        assert signal.getsignal(signal.SIGINT) is previous


# --------------------------------------------------------------------------- utilitários


def test_firewall_command_is_only_text() -> None:
    cmd = main_mod.firewall_command(8443)
    assert cmd.startswith("netsh advfirewall firewall add rule")
    assert "localport=8443" in cmd and "profile=private,domain" in cmd and "dir=in" in cmd
    assert "public" not in cmd


def test_banner_explains_block_rules_and_domain(capsys: pytest.CaptureFixture[str]) -> None:
    main_mod.print_lan_banner("127.0.0.1", 8000, 8443, ["192.168.0.2"])
    out = capsys.readouterr().out
    assert "profile=private,domain" in out
    assert "Remove-NetFirewallRule" in out and "Block" in out
    assert "domínio" in out


def test_pairing_url() -> None:
    assert main_mod.pairing_url("192.168.0.2", 8443, "a b") == (
        "https://192.168.0.2:8443/pair?token=a%20b"
    )
    assert main_mod.pairing_url("192.168.0.2", 8443, None) == "https://192.168.0.2:8443/pair"


def test_print_qr(capsys: pytest.CaptureFixture[str]) -> None:
    assert main_mod.print_qr("https://192.168.0.2:8443/pair?token=x") is True
    assert len(capsys.readouterr().out.splitlines()) > 10


def test_print_qr_fallback(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    import segno

    def boom(*a, **kw):
        raise UnicodeEncodeError("cp1252", "▀", 0, 1, "sem suporte")

    monkeypatch.setattr(segno, "make", boom)
    assert main_mod.print_qr("https://x") is False
    assert "QR code" in capsys.readouterr().out
