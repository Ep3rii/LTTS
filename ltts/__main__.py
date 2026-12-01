"""Inicia o servidor local do LTTS: `python -m ltts [--host] [--port] [--no-browser] [--lan]`.

Com `--lan` (modo celular), sobem dois servidores no mesmo processo servindo o mesmo app:
HTTP em 127.0.0.1:<--port> (uso no PC) e HTTPS em 0.0.0.0:<--lan-port> com certificado
autoassinado (celular na rede local, com pareamento por QR code/PIN).
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import os
import signal
import socket
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from collections.abc import Iterator
from pathlib import Path
from types import FrameType
from typing import TYPE_CHECKING

from ltts import __version__, config

if TYPE_CHECKING:
    import uvicorn

LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python -m ltts",
        description="LTTS: leitura de texto (OCR) e voz, 100% local.",
    )
    p.add_argument("--host", default=config.HOST, help="endereço (padrão: %(default)s)")
    p.add_argument("--port", type=int, default=config.PORT, help="porta (padrão: %(default)s)")
    p.add_argument("--no-browser", action="store_true", help="não abrir o navegador")
    p.add_argument("--reload", action="store_true", help="recarregar ao editar o código (dev)")
    p.add_argument(
        "--allow-remote",
        action="store_true",
        help="permitir host diferente de 127.0.0.1/localhost (expõe o app na rede)",
    )
    p.add_argument(
        "--lan",
        action="store_true",
        help="modo celular: também serve HTTPS na rede local, com pareamento por QR code/PIN",
    )
    p.add_argument(
        "--lan-port",
        type=int,
        default=config.LAN_PORT,
        help="porta HTTPS do modo celular (padrão: %(default)s)",
    )
    return p


def warn_missing_models() -> None:
    """Avisa no console se faltam modelos de OCR ou vozes."""
    from ltts import ocr, tts

    if not ocr.models_available():
        print(
            "[LTTS] AVISO: modelos de OCR (EasyOCR) não encontrados em "
            f"{config.EASYOCR_DIR}. Rode install.bat ou `python scripts/setup_models.py`.",
            file=sys.stderr,
        )
    if not tts.available_voice_ids():
        print(
            f"[LTTS] AVISO: nenhuma voz Piper encontrada em {config.PIPER_DIR}. "
            "Rode install.bat ou `python scripts/setup_models.py`.",
            file=sys.stderr,
        )


def port_in_use(host: str, port: int) -> bool:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        return False
    family, _, _, _, addr = infos[0]
    with socket.socket(family, socket.SOCK_STREAM) as s:
        try:
            s.bind(addr)
        except OSError:
            return True
    return False


def browser_host(host: str) -> str:
    """Host para o navegador/health: 127.0.0.1 para hosts locais ou curingas."""
    if host in LOCAL_HOSTS or host in {"0.0.0.0", "::", ""}:
        return "127.0.0.1"
    return f"[{host}]" if ":" in host else host


def open_browser_when_ready(port: int, host: str = "127.0.0.1", timeout: float = 60.0) -> None:
    """Espera /api/health responder e abre o navegador padrão."""
    base = f"http://{browser_host(host)}:{port}"
    health = f"{base}/api/health"
    # Opener SEM proxy: com HTTP_PROXY ou proxy do Windows configurado, o urlopen padrão
    # mandaria esta requisição de loopback para o proxy (tráfego de rede e navegador que
    # nunca abre).
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with opener.open(health, timeout=1) as resp:
                if resp.status == 200:
                    webbrowser.open(f"{base}/")
                    return
        except OSError:
            pass
        time.sleep(0.25)
    print("[LTTS] O servidor demorou a responder; abra o navegador manualmente.", file=sys.stderr)


# --------------------------------------------------------------------------- modo celular

LAN_BIND_HOST = "0.0.0.0"
FIREWALL_RULE_NAME = "LTTS (celular)"


FIREWALL_PROFILES = "private,domain"
"""Perfis de rede liberados: privada (casa) e domínio (PC de empresa; o usuário não consegue
mudar uma rede de domínio para privada). Nunca a rede pública."""

PYTHON_BLOCK_RULES_COMMAND = (
    "Get-NetFirewallRule -Direction Inbound | Where-Object { $_.DisplayName -like 'Python*' "
    "-and $_.Action -eq 'Block' } | Remove-NetFirewallRule"
)
"""PowerShell (admin) que apaga as regras de BLOQUEIO que o Windows cria para o Python quando
o aviso do firewall é recusado — bloqueio vence liberação, então a regra da porta sozinha
não resolveria. Só exibido, nunca executado."""


def firewall_command(lan_port: int) -> str:
    """Comando (só exibido, nunca executado) que libera a porta HTTPS nas redes privada e de
    domínio."""
    return (
        f'netsh advfirewall firewall add rule name="{FIREWALL_RULE_NAME}" dir=in '
        f"action=allow protocol=TCP localport={lan_port} profile={FIREWALL_PROFILES}"
    )


def pairing_url(ip: str, lan_port: int, token: str | None) -> str:
    base = f"https://{ip}:{lan_port}/pair"
    return f"{base}?token={urllib.parse.quote(token, safe='')}" if token else base


def print_qr(url: str) -> bool:
    """Mostra o QR code de `url` no terminal; False se o console não conseguir exibir."""
    with contextlib.suppress(AttributeError, OSError, ValueError):
        sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
    try:
        import segno

        segno.make(url, error="m").terminal(compact=True)
        sys.stdout.flush()
        return True
    except Exception:  # console sem UTF-8 etc.: cai para só a URL
        print("[LTTS] (não foi possível desenhar o QR code neste console; use a URL acima)")
        return False


def pairing_credentials() -> tuple[str | None, str | None]:
    """(token, PIN) do pareamento atual; (None, None) se não for possível obtê-los."""
    try:
        from ltts.pairing import get_pairing

        info = get_pairing().info()
        return str(info["token"]), str(info["pin"])
    except Exception as exc:
        print(f"[LTTS] AVISO: pareamento indisponível ({exc}).", file=sys.stderr)
        return None, None


def print_lan_banner(http_host: str, http_port: int, lan_port: int, ips: list[str]) -> None:
    token, pin = pairing_credentials()
    urls = [pairing_url(ip, lan_port, token) for ip in ips]
    print(f"[LTTS] {__version__} (Ctrl+C para sair)")
    print(f"[LTTS] Neste computador: http://{browser_host(http_host)}:{http_port}/")
    print(f"[LTTS] Modo celular ativo: HTTPS na porta {lan_port}. IPs deste PC: {', '.join(ips)}")
    print("[LTTS] No celular, conectado à mesma rede Wi-Fi, escaneie o QR code ou abra:")
    for url in urls:
        print(f"         {url}")
    if pin:
        print(f"[LTTS] Ou abra https://{ips[0]}:{lan_port}/pair e digite o PIN {pin}")
    print_qr(urls[0])
    print(
        "[LTTS] O celular vai avisar que a conexão não é particular: o certificado é "
        "autoassinado, gerado neste PC. Android: Avançado > Continuar. iPhone: Mostrar "
        "detalhes > visitar este site."
    )
    print(
        "[LTTS] Firewall: na primeira vez o Windows pergunta se pode liberar o Python; "
        'marque "Redes privadas" (e "Redes de domínio", se for um PC de empresa) e '
        "clique em Permitir. Se o celular não conectar, rode como administrador:"
    )
    print(f"         {firewall_command(lan_port)}")
    print(
        "[LTTS] Se o aviso foi recusado, o Windows criou regras que BLOQUEIAM o Python e "
        "elas vencem a regra acima. Apague-as antes (PowerShell como administrador):"
    )
    print(f"         {PYTHON_BLOCK_RULES_COMMAND}")
    print(
        "[LTTS] Em PC de empresa (rede de domínio), uma política da TI pode ignorar regras "
        "locais; nesse caso peça à TI para liberar a porta "
        f"{lan_port}/TCP."
    )


def make_server(config_obj: uvicorn.Config) -> uvicorn.Server:
    """`uvicorn.Server` que não captura sinais (quem cuida é `run_servers`)."""
    import uvicorn

    class _Server(uvicorn.Server):
        @contextlib.contextmanager
        def capture_signals(self) -> Iterator[None]:
            yield

    return _Server(config_obj)


def build_lan_configs(
    app: object, http_host: str, http_port: int, lan_port: int, cert: Path, key: Path
) -> list[uvicorn.Config]:
    """Configs dos dois servidores: HTTP no loopback e HTTPS na rede local.

    `proxy_headers=False`: não há proxy reverso, então o IP do socket é o do cliente e
    nenhum cabeçalho X-Forwarded-For pode fingir ser outro (local x remoto).
    """
    import uvicorn

    common: dict = {"log_level": "info", "proxy_headers": False, "server_header": False}
    return [
        uvicorn.Config(app, host=http_host, port=http_port, **common),
        uvicorn.Config(
            app,
            host=LAN_BIND_HOST,
            port=lan_port,
            ssl_certfile=str(cert),
            ssl_keyfile=str(key),
            **common,
        ),
    ]


async def _serve_all(servers: list[uvicorn.Server]) -> list[uvicorn.Server]:
    """Roda todos; devolve os que falharam ao iniciar (uvicorn chama sys.exit ao não
    conseguir abrir a porta)."""
    failed: list[uvicorn.Server] = []

    async def run(server: uvicorn.Server) -> None:
        try:
            await server.serve()
        except SystemExit as exc:
            # Capturado aqui para não atravessar o gather (que cancelaria o outro servidor
            # no meio da inicialização, com vários tracebacks no console).
            if exc.code not in (0, None):
                failed.append(server)
        finally:
            # Se um parar (erro ao abrir a porta, Ctrl+C...), os outros param junto.
            for other in servers:
                other.should_exit = True

    await asyncio.gather(*(run(s) for s in servers))
    return failed


def run_servers(servers: list[uvicorn.Server]) -> list[uvicorn.Server]:
    """Roda os servidores no mesmo loop; Ctrl+C encerra todos (o 2º Ctrl+C força).

    Devolve os servidores que não conseguiram iniciar (lista vazia se tudo correu bem)."""
    from uvicorn.server import HANDLED_SIGNALS

    def handle_exit(sig: int, frame: FrameType | None) -> None:
        for server in servers:
            if server.should_exit and sig == signal.SIGINT:
                server.force_exit = True
            else:
                server.should_exit = True

    original = {}
    if threading.current_thread() is threading.main_thread():
        for sig in HANDLED_SIGNALS:
            original[sig] = signal.signal(sig, handle_exit)
    try:
        return asyncio.run(_serve_all(servers))  # loop padrão do asyncio (Proactor no Windows)
    finally:
        for sig, handler in original.items():
            signal.signal(sig, handler)


def run_lan(args: argparse.Namespace) -> int:
    """Modo celular: HTTP no loopback + HTTPS na rede local, mesmo app, mesmo processo."""
    from ltts import net

    ips = net.local_ipv4_addresses()
    if not ips:
        print(
            "[LTTS] AVISO: nenhum endereço de rede local encontrado (Wi-Fi ou cabo "
            "conectado?). Iniciando só para este computador, sem o modo celular.",
            file=sys.stderr,
        )
        return run_single(args)

    try:
        cert, key = net.ensure_certificate(config.CERT_DIR, ips, socket.gethostname())
    except (OSError, ValueError) as exc:
        print(
            f"[LTTS] Não foi possível criar o certificado HTTPS em {config.CERT_DIR}: {exc}",
            file=sys.stderr,
        )
        return 1

    # Lidos por ltts.api ao criar o app: precisam ser definidos ANTES do import.
    os.environ["LTTS_ALLOW_REMOTE"] = "1" if args.allow_remote else "0"
    os.environ["LTTS_LAN"] = "1"
    os.environ["LTTS_LAN_PORT"] = str(args.lan_port)
    config.LAN_PORT = args.lan_port

    from ltts.api import app

    print_lan_banner(args.host, args.port, args.lan_port, ips)
    warn_missing_models()

    if not args.no_browser:
        threading.Thread(
            target=open_browser_when_ready, args=(args.port, args.host), daemon=True
        ).start()

    configs = build_lan_configs(app, args.host, args.port, args.lan_port, cert, key)
    failed = run_servers([make_server(c) for c in configs])
    if failed:
        for server in failed:
            port = getattr(getattr(server, "config", None), "port", "?")
            print(
                f"[LTTS] Não foi possível abrir a porta {port}. Ela pode estar em uso por "
                "outro programa (o LTTS já está aberto?). Use --port ou --lan-port para "
                "escolher outra.",
                file=sys.stderr,
            )
        return 1
    return 0


def run_single(args: argparse.Namespace) -> int:
    """Modo normal: um servidor HTTP (por padrão só no loopback)."""
    print(
        f"[LTTS] {__version__} em http://{browser_host(args.host)}:{args.port}/ (Ctrl+C para sair)"
    )
    warn_missing_models()

    if not args.no_browser:
        threading.Thread(
            target=open_browser_when_ready, args=(args.port, args.host), daemon=True
        ).start()

    # Lido por ltts.api: com --allow-remote, o filtro de Host aceita outros nomes.
    os.environ["LTTS_ALLOW_REMOTE"] = "1" if args.allow_remote else "0"
    os.environ["LTTS_LAN"] = "0"

    import uvicorn

    # proxy_headers=False: não há proxy reverso. Com o padrão do uvicorn, um X-Forwarded-For
    # vindo de algo no próprio PC (proxy de desenvolvimento, filtro web do antivírus) faria
    # o PC parecer um cliente remoto e receber 403.
    uvicorn.run(
        "ltts.api:app",
        host=args.host,
        port=args.port,
        log_level="info",
        reload=args.reload,
        proxy_headers=False,
        server_header=False,
    )
    return 0


def validate_args(args: argparse.Namespace) -> int | None:
    """Código de saída se os argumentos forem inválidos ou as portas estiverem ocupadas."""
    if args.host not in LOCAL_HOSTS and not args.allow_remote:
        print(
            f"[LTTS] Recusado: host {args.host!r} exporia o app na rede. Por privacidade, "
            "use 127.0.0.1 ou passe --allow-remote se souber o que está fazendo. Para usar "
            "o celular, prefira --lan (HTTPS com pareamento).",
            file=sys.stderr,
        )
        return 2
    if not 0 < args.port < 65536:
        print(f"[LTTS] Porta inválida: {args.port}.", file=sys.stderr)
        return 2
    if args.lan:
        if args.reload:
            print(
                "[LTTS] --reload não funciona junto com --lan. Use só um dos dois.",
                file=sys.stderr,
            )
            return 2
        if not 0 < args.lan_port < 65536:
            print(f"[LTTS] Porta inválida: {args.lan_port}.", file=sys.stderr)
            return 2
        if args.lan_port == args.port:
            print(
                f"[LTTS] --port e --lan-port precisam ser diferentes (ambas {args.port}).",
                file=sys.stderr,
            )
            return 2
    if port_in_use(args.host, args.port):
        print(
            f"[LTTS] A porta {args.port} já está em uso. O LTTS já está aberto? "
            "Use --port para escolher outra.",
            file=sys.stderr,
        )
        return 1
    if args.lan and port_in_use(LAN_BIND_HOST, args.lan_port):
        print(
            f"[LTTS] A porta {args.lan_port} já está em uso. O LTTS já está aberto? "
            "Use --lan-port para escolher outra.",
            file=sys.stderr,
        )
        return 1
    return None


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    error = validate_args(args)
    if error is not None:
        return error
    return run_lan(args) if args.lan else run_single(args)


if __name__ == "__main__":
    sys.exit(main())
