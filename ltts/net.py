"""Rede local do modo celular: IPs da máquina e certificado HTTPS autoassinado.

Nada aqui acessa a internet. O "truque" do socket UDP só consulta a tabela de rotas do
sistema (um `connect` em UDP não envia pacotes).
"""

from __future__ import annotations

import contextlib
import datetime as dt
import ipaddress
import os
import re
import socket
import tempfile
from pathlib import Path

CERT_FILENAME = "cert.pem"
KEY_FILENAME = "key.pem"
DER_FILENAME = "ltts-local.crt"
CERT_COMMON_NAME = "LTTS (local)"
CERT_VALIDITY_DAYS = 397  # limite aceito por iOS/Chrome para certificados de servidor
CERT_RENEW_BEFORE_DAYS = 30

# Ordem de preferência: 192.168/16 > 10/8 > 172.16/12 (RFC1918) > 100.64/10 (CGNAT,
# ex.: Tailscale) > demais endereços globais.
_RANKED_NETWORKS: tuple[ipaddress.IPv4Network, ...] = (
    ipaddress.IPv4Network("192.168.0.0/16"),
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("100.64.0.0/10"),
)
_PRIVATE_RANKS = 3  # os três primeiros de _RANKED_NETWORKS são RFC1918

# Destino para descobrir a interface da rota PADRÃO (nenhum pacote sai). É um endereço de
# documentação (TEST-NET-1, RFC 5737): não pertence a nenhuma rede local nem a rotas de VPN
# com split tunnel (que costumam cobrir 10/8 ou 172.16/12), então só a rota padrão o cobre.
_ROUTE_PROBE = ("192.0.2.1", 1)

_DNS_LABEL = re.compile(r"^(?!-)[a-z0-9-]{1,63}(?<!-)$")


# --------------------------------------------------------------------------- IPs


def _usable(ip: str) -> ipaddress.IPv4Address | None:
    try:
        addr = ipaddress.IPv4Address(ip)
    except ValueError:
        return None
    if (
        addr.is_loopback
        or addr.is_link_local
        or addr.is_unspecified
        or addr.is_multicast
        or addr == ipaddress.IPv4Address("255.255.255.255")
    ):
        return None
    return addr


def _rank(addr: ipaddress.IPv4Address) -> int:
    for i, net in enumerate(_RANKED_NETWORKS):
        if addr in net:
            return i
    return len(_RANKED_NETWORKS)


def _hostname_ipv4s() -> list[str]:
    """IPv4 associados ao nome da máquina (todas as interfaces, no Windows)."""
    try:
        infos = socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
    except OSError:
        return []
    return [str(info[4][0]) for info in infos]


def _route_ipv4() -> str | None:
    """IPv4 da interface da rota padrão (UDP "connect" não envia pacotes)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(_ROUTE_PROBE)
            return str(s.getsockname()[0])
    except OSError:
        return None


def local_ipv4_addresses() -> list[str]:
    """IPv4 desta máquina utilizáveis na rede local, do mais provável ao menos provável.

    Exclui loopback, link-local (169.254/16) e 0.0.0.0. Ordena RFC1918 (192.168 > 10 >
    172.16/12), depois CGNAT (100.64/10) e por fim outros. Exceção: se a interface da rota
    padrão for privada, ela vem primeiro — é quase sempre a Wi-Fi/Ethernet de verdade, e
    não um adaptador virtual (VirtualBox, Hyper-V, WSL) que também usa 192.168.x/172.x.
    """
    route = _route_ipv4()
    candidates = ([route] if route else []) + _hostname_ipv4s()
    seen: dict[str, ipaddress.IPv4Address] = {}
    for ip in candidates:
        addr = _usable(ip)
        if addr is not None and str(addr) not in seen:
            seen[str(addr)] = addr
    route_addr = _usable(route) if route else None
    route_first = route_addr is not None and _rank(route_addr) < _PRIVATE_RANKS

    def key(item: tuple[int, ipaddress.IPv4Address]) -> tuple[int, int, int]:
        index, addr = item
        pinned = 0 if route_first and addr == route_addr else 1
        return (pinned, _rank(addr), index)

    ordered = sorted(enumerate(seen.values()), key=key)
    return [str(addr) for _, addr in ordered]


def primary_ipv4() -> str | None:
    """O IPv4 mais provável para o celular alcançar este PC, ou None."""
    ips = local_ipv4_addresses()
    return ips[0] if ips else None


# --------------------------------------------------------------------------- certificado


def _dns_names(hostname: str) -> list[str]:
    names = ["localhost"]
    host = (hostname or "").strip().lower().rstrip(".")
    labels = host.split(".") if host else []
    if labels and all(_DNS_LABEL.match(label) for label in labels) and host != "localhost":
        names.append(host)
        if not host.endswith(".local"):
            names.append(f"{host}.local")
    return names


def _atomic_write(path: Path, data: bytes, private: bool = False) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if private:
            with contextlib.suppress(OSError):
                os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _existing_is_usable(cert_path: Path, key_path: Path, ips: list[str], dns: list[str]) -> bool:
    """Certificado atual serve? Precisa cobrir localhost, o nome da máquina e o IP
    principal (`ips[0]`). Os demais IPs não contam: adaptadores virtuais (Hyper-V/WSL),
    VPNs e hotspot mudam de IP a cada boot e trocariam o certificado (e a confiança já dada
    no celular) sem necessidade."""
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization

    try:
        cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
        key = serialization.load_pem_private_key(key_path.read_bytes(), password=None)
    except (OSError, ValueError, TypeError):
        return False
    now = dt.datetime.now(dt.UTC)
    if cert.not_valid_before_utc > now + dt.timedelta(minutes=5):
        return False
    if cert.not_valid_after_utc - now < dt.timedelta(days=CERT_RENEW_BEFORE_DAYS):
        return False
    # Chave e certificado precisam ser o par certo (escrita interrompida, troca manual...).
    pub = serialization.PublicFormat.SubjectPublicKeyInfo
    enc = serialization.Encoding.DER
    if cert.public_key().public_bytes(enc, pub) != key.public_key().public_bytes(enc, pub):
        return False
    try:
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        return False
    have_ips = {str(ip) for ip in san.get_values_for_type(x509.IPAddress)}
    have_dns = {name.lower() for name in san.get_values_for_type(x509.DNSName)}
    need_ips = {"127.0.0.1", *ips[:1]}
    return need_ips <= have_ips and set(dns) <= have_dns


def _generate(ips: list[str], dns: list[str]) -> tuple[bytes, bytes, bytes]:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, CERT_COMMON_NAME)])
    not_before = dt.datetime.now(dt.UTC).replace(microsecond=0) - dt.timedelta(hours=1)
    not_after = not_before + dt.timedelta(days=CERT_VALIDITY_DAYS)
    ip_list: list[str] = []
    for ip in ["127.0.0.1", *ips]:
        if ip not in ip_list:
            ip_list.append(ip)
    san = x509.SubjectAlternativeName(
        [x509.DNSName(n) for n in dns]
        + [x509.IPAddress(ipaddress.ip_address(ip)) for ip in ip_list]
    )
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(not_before)
        .not_valid_after(not_after)
        .add_extension(san, critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption(),
    )
    return (
        cert.public_bytes(serialization.Encoding.PEM),
        key_pem,
        cert.public_bytes(serialization.Encoding.DER),
    )


def ensure_certificate(cert_dir: Path, ips: list[str], hostname: str) -> tuple[Path, Path]:
    """Garante um certificado autoassinado para `ips`; retorna (cert.pem, key.pem).

    `ips` vem em ordem de preferência (o primeiro é o IP principal, o do QR code).
    Reaproveita o atual se ainda vale por mais de 30 dias, casa com a chave e o SAN cobre
    localhost, 127.0.0.1, o nome da máquina e o IP principal — um IP secundário novo
    (adaptador virtual, VPN) não troca o certificado. Senão gera outro com todos os `ips`
    (RSA 2048, SHA-256, 397 dias). Também grava `ltts-local.crt` (DER), para instalação
    opcional.
    """
    cert_dir = Path(cert_dir)
    cert_dir.mkdir(parents=True, exist_ok=True)
    cert_path = cert_dir / CERT_FILENAME
    key_path = cert_dir / KEY_FILENAME
    der_path = cert_dir / DER_FILENAME
    ips = [str(ipaddress.IPv4Address(ip)) for ip in ips]
    dns = _dns_names(hostname)

    if _existing_is_usable(cert_path, key_path, ips, dns):
        if not der_path.is_file():
            from cryptography import x509
            from cryptography.hazmat.primitives import serialization

            cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
            _atomic_write(der_path, cert.public_bytes(serialization.Encoding.DER))
        return cert_path, key_path

    cert_pem, key_pem, cert_der = _generate(ips, dns)
    _atomic_write(key_path, key_pem, private=True)
    _atomic_write(cert_path, cert_pem)
    _atomic_write(der_path, cert_der)
    return cert_path, key_path
