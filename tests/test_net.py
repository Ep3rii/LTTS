"""Testes de ltts.net: IPs da rede local e certificado HTTPS autoassinado."""

from __future__ import annotations

import datetime as dt
import ipaddress
import socket
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from ltts import net

# --------------------------------------------------------------------------- IPs


def _fake_getaddrinfo(ips: list[str]):
    def fake(host, port, family=0, *args, **kwargs):
        assert family == socket.AF_INET
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 0)) for ip in ips]

    return fake


@pytest.fixture
def no_route(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(net, "_route_ipv4", lambda: None)


def test_filters_and_orders_addresses(monkeypatch: pytest.MonkeyPatch, no_route: None) -> None:
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        _fake_getaddrinfo(
            [
                "127.0.0.1",
                "127.5.5.5",
                "169.254.83.107",
                "0.0.0.0",
                "100.101.102.103",  # CGNAT (Tailscale)
                "172.20.1.1",
                "8.8.4.4",  # global: por último
                "10.0.0.5",
                "192.168.1.10",
                "10.0.0.5",  # duplicata
                "224.0.0.1",  # multicast
                "não-é-ip",
            ]
        ),
    )
    assert net.local_ipv4_addresses() == [
        "192.168.1.10",
        "10.0.0.5",
        "172.20.1.1",
        "100.101.102.103",
        "8.8.4.4",
    ]
    assert net.primary_ipv4() == "192.168.1.10"


def test_rfc1918_before_cgnat(monkeypatch: pytest.MonkeyPatch, no_route: None) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo(["100.64.0.1", "172.31.0.9"]))
    assert net.local_ipv4_addresses() == ["172.31.0.9", "100.64.0.1"]


def test_172_outside_rfc1918_is_not_private(
    monkeypatch: pytest.MonkeyPatch, no_route: None
) -> None:
    # 172.32.x não é RFC1918: fica depois do CGNAT.
    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo(["172.32.0.1", "100.64.0.1"]))
    assert net.local_ipv4_addresses() == ["100.64.0.1", "172.32.0.1"]


def test_private_default_route_comes_first(monkeypatch: pytest.MonkeyPatch) -> None:
    # Wi-Fi real em 10.x e adaptador virtual (VirtualBox) em 192.168.56.1.
    monkeypatch.setattr(net, "_route_ipv4", lambda: "10.1.2.3")
    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo(["192.168.56.1", "10.1.2.3"]))
    assert net.local_ipv4_addresses() == ["10.1.2.3", "192.168.56.1"]
    assert net.primary_ipv4() == "10.1.2.3"


def test_route_ip_added_even_if_missing_from_hostname(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(net, "_route_ipv4", lambda: "192.168.0.7")
    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo(["127.0.0.1"]))
    assert net.local_ipv4_addresses() == ["192.168.0.7"]


def test_cgnat_default_route_is_not_pinned(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(net, "_route_ipv4", lambda: "100.64.9.9")
    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo(["192.168.1.2"]))
    assert net.local_ipv4_addresses() == ["192.168.1.2", "100.64.9.9"]


def test_no_addresses(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*args, **kwargs):
        raise socket.gaierror("sem rede")

    monkeypatch.setattr(net, "_route_ipv4", lambda: "127.0.0.1")
    monkeypatch.setattr(socket, "getaddrinfo", boom)
    assert net.local_ipv4_addresses() == []
    assert net.primary_ipv4() is None


def test_route_probe_uses_udp_connect_only(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple] = []

    class FakeSocket:
        def __init__(self, family, kind):
            calls.append(("new", family, kind))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def connect(self, addr):
            calls.append(("connect", addr))

        def getsockname(self):
            return ("192.168.1.202", 50000)

        def send(self, *a):  # pragma: no cover - não pode ser chamado
            raise AssertionError("não deveria enviar pacotes")

        sendto = send

    monkeypatch.setattr(socket, "socket", FakeSocket)
    assert net._route_ipv4() == "192.168.1.202"
    assert calls[0] == ("new", socket.AF_INET, socket.SOCK_DGRAM)
    probe = ipaddress.ip_address(calls[1][1][0])
    # Regressão: o destino não pode estar em redes que VPNs com split tunnel roteiam
    # (10/8, 172.16/12, 192.168/16, 100.64/10), senão a "rota padrão" seria a da VPN.
    assert not any(probe in n for n in net._RANKED_NETWORKS)
    assert probe in ipaddress.ip_network("192.0.2.0/24")  # TEST-NET-1: nunca roteável


def test_vpn_route_does_not_win_over_wifi(monkeypatch: pytest.MonkeyPatch) -> None:
    """Com uma VPN 10/8 e a Wi-Fi 192.168, a sonda segue a rota padrão (Wi-Fi)."""

    def fake_route_table(dest: str) -> str:
        addr = ipaddress.ip_address(dest)
        if addr in ipaddress.ip_network("10.0.0.0/8"):
            return "10.8.0.5"  # rota mais específica da VPN
        return "192.168.1.10"  # rota padrão

    class FakeSocket:
        def __init__(self, family, kind):
            self.dest = None

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def connect(self, addr):
            self.dest = addr[0]

        def getsockname(self):
            return (fake_route_table(self.dest), 50000)

    monkeypatch.setattr(socket, "socket", FakeSocket)
    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo(["10.8.0.5", "192.168.1.10"]))
    assert net.local_ipv4_addresses() == ["192.168.1.10", "10.8.0.5"]


def test_route_probe_without_network(monkeypatch: pytest.MonkeyPatch) -> None:
    class FailingSocket:
        def __init__(self, *a):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def connect(self, addr):
            raise OSError("rede inacessível")

    monkeypatch.setattr(socket, "socket", FailingSocket)
    assert net._route_ipv4() is None


def test_real_machine_addresses_are_valid() -> None:
    for ip in net.local_ipv4_addresses():
        addr = ipaddress.IPv4Address(ip)
        assert not addr.is_loopback and not addr.is_link_local and not addr.is_unspecified


# --------------------------------------------------------------------------- certificado

IPS = ["192.168.1.202", "100.64.1.2"]


def _load(path: Path) -> x509.Certificate:
    return x509.load_pem_x509_certificate(path.read_bytes())


def test_certificate_contents(tmp_path: Path) -> None:
    cert_path, key_path = net.ensure_certificate(tmp_path / "certs", IPS, "WS-Sin05")
    assert cert_path == tmp_path / "certs" / "cert.pem"
    assert key_path == tmp_path / "certs" / "key.pem"
    cert = _load(cert_path)

    assert cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME)[0].value == "LTTS (local)"
    assert cert.issuer == cert.subject
    assert cert.signature_hash_algorithm is not None
    assert cert.signature_hash_algorithm.name == "sha256"
    pub = cert.public_key()
    assert isinstance(pub, rsa.RSAPublicKey) and pub.key_size == 2048

    assert cert.not_valid_after_utc - cert.not_valid_before_utc == dt.timedelta(days=397)
    now = dt.datetime.now(dt.UTC)
    assert cert.not_valid_before_utc <= now <= cert.not_valid_after_utc

    san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert set(san.get_values_for_type(x509.DNSName)) == {
        "localhost",
        "ws-sin05",
        "ws-sin05.local",
    }
    assert {str(ip) for ip in san.get_values_for_type(x509.IPAddress)} == {"127.0.0.1", *IPS}

    bc = cert.extensions.get_extension_for_class(x509.BasicConstraints)
    assert bc.critical and bc.value.ca is False
    ku = cert.extensions.get_extension_for_class(x509.KeyUsage).value
    assert ku.digital_signature and ku.key_encipherment and not ku.key_cert_sign
    eku = cert.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
    assert list(eku) == [ExtendedKeyUsageOID.SERVER_AUTH]

    # A chave privada é o par do certificado.
    key = serialization.load_pem_private_key(key_path.read_bytes(), password=None)
    assert key.public_key().public_numbers() == pub.public_numbers()

    # .crt em DER = mesmo certificado.
    der = (tmp_path / "certs" / "ltts-local.crt").read_bytes()
    assert x509.load_der_x509_certificate(der) == cert

    # Nenhum temporário da escrita atômica sobrou.
    assert sorted(p.name for p in (tmp_path / "certs").iterdir()) == [
        "cert.pem",
        "key.pem",
        "ltts-local.crt",
    ]


def test_certificate_reused_when_it_covers_ips(tmp_path: Path) -> None:
    net.ensure_certificate(tmp_path, IPS, "pc")
    first = (tmp_path / "cert.pem").read_bytes()
    first_key = (tmp_path / "key.pem").read_bytes()
    net.ensure_certificate(tmp_path, IPS, "pc")
    net.ensure_certificate(tmp_path, IPS[:1], "pc")  # subconjunto: ainda cobre
    assert (tmp_path / "cert.pem").read_bytes() == first
    assert (tmp_path / "key.pem").read_bytes() == first_key


def test_certificate_regenerated_for_new_ip(tmp_path: Path) -> None:
    net.ensure_certificate(tmp_path, IPS[:1], "pc")
    first = _load(tmp_path / "cert.pem")
    net.ensure_certificate(tmp_path, ["10.0.0.9", *IPS[:1]], "pc")
    second = _load(tmp_path / "cert.pem")
    assert second.serial_number != first.serial_number
    san = second.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert "10.0.0.9" in {str(ip) for ip in san.get_values_for_type(x509.IPAddress)}
    der = (tmp_path / "ltts-local.crt").read_bytes()
    assert x509.load_der_x509_certificate(der) == second


def test_certificate_kept_when_only_a_secondary_ip_changes(tmp_path: Path) -> None:
    """Regressão: o IP do adaptador virtual (Hyper-V/WSL) muda a cada boot; o certificado
    (e a confiança dada no celular) continua o mesmo enquanto o IP principal for igual."""
    net.ensure_certificate(tmp_path, [IPS[0], "172.20.1.1"], "pc")
    first = (tmp_path / "cert.pem").read_bytes()
    net.ensure_certificate(tmp_path, [IPS[0], "172.29.7.7"], "pc")
    assert (tmp_path / "cert.pem").read_bytes() == first


def test_certificate_regenerated_for_new_hostname(tmp_path: Path) -> None:
    net.ensure_certificate(tmp_path, IPS, "pc-antigo")
    first = _load(tmp_path / "cert.pem")
    net.ensure_certificate(tmp_path, IPS, "pc-novo")
    assert _load(tmp_path / "cert.pem").serial_number != first.serial_number


def test_certificate_regenerated_near_expiry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(net, "CERT_VALIDITY_DAYS", 20)
    net.ensure_certificate(tmp_path, IPS, "pc")
    short = _load(tmp_path / "cert.pem")
    assert short.not_valid_after_utc - short.not_valid_before_utc == dt.timedelta(days=20)
    monkeypatch.setattr(net, "CERT_VALIDITY_DAYS", 397)
    net.ensure_certificate(tmp_path, IPS, "pc")
    renewed = _load(tmp_path / "cert.pem")
    assert renewed.serial_number != short.serial_number
    assert renewed.not_valid_after_utc - dt.datetime.now(dt.UTC) > dt.timedelta(days=390)


def test_certificate_regenerated_when_key_does_not_match(tmp_path: Path) -> None:
    net.ensure_certificate(tmp_path, IPS, "pc")
    first = _load(tmp_path / "cert.pem")
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    (tmp_path / "key.pem").write_bytes(
        other.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    net.ensure_certificate(tmp_path, IPS, "pc")
    assert _load(tmp_path / "cert.pem").serial_number != first.serial_number


def test_certificate_regenerated_when_corrupted(tmp_path: Path) -> None:
    (tmp_path / "cert.pem").write_text("lixo")
    (tmp_path / "key.pem").write_text("lixo")
    cert_path, _ = net.ensure_certificate(tmp_path, IPS, "pc")
    assert _load(cert_path).subject.rfc4514_string() == "CN=LTTS (local)"


def test_missing_der_is_rewritten_on_reuse(tmp_path: Path) -> None:
    net.ensure_certificate(tmp_path, IPS, "pc")
    pem = (tmp_path / "cert.pem").read_bytes()
    (tmp_path / "ltts-local.crt").unlink()
    net.ensure_certificate(tmp_path, IPS, "pc")
    assert (tmp_path / "cert.pem").read_bytes() == pem  # reaproveitado
    der = (tmp_path / "ltts-local.crt").read_bytes()
    assert x509.load_der_x509_certificate(der) == x509.load_pem_x509_certificate(pem)


@pytest.mark.parametrize(
    ("hostname", "expected"),
    [
        ("DESKTOP-ABC123", ["localhost", "desktop-abc123", "desktop-abc123.local"]),
        ("meu-pc.local", ["localhost", "meu-pc.local"]),
        ("nome com espaço", ["localhost"]),
        ("pc_sublinhado", ["localhost"]),
        ("", ["localhost"]),
        ("localhost", ["localhost"]),
    ],
)
def test_dns_names(hostname: str, expected: list[str]) -> None:
    assert net._dns_names(hostname) == expected


def test_invalid_ip_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        net.ensure_certificate(tmp_path, ["999.1.1.1"], "pc")
