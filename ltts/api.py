"""App FastAPI do LTTS: OCR, pré-visualização, TTS, PDF e lote, tudo local.

No modo celular (LTTS_LAN=1) também atende aparelhos da rede local, com pareamento.
"""

from __future__ import annotations

import base64
import contextlib
import functools
import io
import ipaddress
import json
import logging
import math
import os
import socket
import tempfile
import threading
from collections.abc import Iterable, Iterator
from typing import IO, Annotated, Any

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import (
    FileResponse,
    HTMLResponse,
    JSONResponse,
    RedirectResponse,
    Response,
)
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.responses import StreamingResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from ltts import __version__, config, host_audio, ocr, pdf, preprocess, tts
from ltts.errors import (
    InvalidImageError,
    InvalidPdfError,
    LttsError,
    ModelsMissingError,
    VoiceNotFoundError,
)
from ltts.pairing import COOKIE_MAX_AGE_S, PairingLockedError, PairingManager, get_pairing

logger = logging.getLogger("ltts.api")

NDJSON = "application/x-ndjson"
CHUNK_SIZE = 1024 * 1024
MSG_OCR_MISSING = (
    "Modelos de OCR (EasyOCR) não encontrados. Rode install.bat ou "
    "`python scripts/setup_models.py`."
)
MSG_UNEXPECTED = "Erro inesperado ao processar o arquivo."
MAX_BATCH_BYTES = 512 * 1024 * 1024
"""Tamanho máximo do corpo de uma requisição /api/batch (todos os arquivos somados)."""
MAX_JSON_BYTES = 1024 * 1024
"""Tamanho máximo do corpo de requisições sem upload (ex.: /api/tts)."""
MULTIPART_OVERHEAD = 1024 * 1024
"""Folga para cabeçalhos e campos do multipart além do arquivo em si."""
LOCAL_HOSTNAMES = frozenset({"127.0.0.1", "localhost", "::1"})
HEAVY_CONCURRENCY = 2
"""Quantas decodificações/OCR de imagem rodam ao mesmo tempo (limita o pico de memória)."""
_heavy_slots = threading.BoundedSemaphore(HEAVY_CONCURRENCY)
SESSION_COOKIE = "ltts_session"
CERT_DER_NAME = "ltts-local.crt"
MSG_NOT_PAIRED = "Este aparelho não está pareado. Escaneie o QR code ou digite o PIN."
MSG_REMOTE_DISABLED = (
    "Acesso pela rede desativado. Para usar no celular, inicie o LTTS com start-lan.bat."
)
MSG_LOCAL_ONLY = "Disponível apenas no computador onde o LTTS está rodando."
MSG_HOST_AUDIO_UNAVAILABLE = "Tocar o áudio no computador só é possível com o LTTS no Windows."
PUBLIC_GET_PATHS = frozenset({"/pair", "/favicon.svg", f"/{CERT_DER_NAME}", "/api/health"})
"""Rotas GET liberadas para aparelhos da rede ainda não pareados (além de /static/*)."""
PUBLIC_POST_PATHS = frozenset({"/api/pair"})
_TRUE = {"true", "1", "on", "yes", "sim"}
_FALSE = {"false", "0", "off", "no", "nao", "não"}


# --------------------------------------------------------------------------- engines
# Acessados por estas funções para que os testes possam substituí-los (monkeypatch).


def get_ocr_engine(languages: Iterable[str] | None = None) -> ocr.OcrEngine:
    """Engine de OCR (cacheado em ocr.get_engine)."""
    return ocr.get_engine(languages)


def get_tts_engine() -> tts.TtsEngine:
    """Engine de TTS (singleton em tts.get_tts)."""
    return tts.get_tts()


def ocr_models_available() -> bool:
    """True se os modelos do EasyOCR estão em models/."""
    return ocr.models_available()


class _LazyOcr:
    """Proxy de OCR que só verifica modelos/carrega o engine quando uma página precisa."""

    def __init__(self, languages: tuple[str, ...]) -> None:
        self.languages = languages

    def read(self, img: Any, *args: Any, **kwargs: Any) -> Any:
        if not ocr_models_available():
            raise ModelsMissingError(MSG_OCR_MISSING)
        return get_ocr_engine(self.languages).read(img, *args, **kwargs)


# --------------------------------------------------------------------------- helpers


def parse_bool(value: str | bool | None, default: bool, field: str = "campo") -> bool:
    """Converte "true/false/1/0/on/off" (e vazio -> default) em bool."""
    if value is None or isinstance(value, bool):
        return default if value is None else value
    v = value.strip().lower()
    if not v:
        return default
    if v in _TRUE:
        return True
    if v in _FALSE:
        return False
    raise ValueError(f"Valor inválido para {field}: {value!r} (use true ou false).")


def parse_float(value: str | None, default: float, field: str) -> float:
    if value is None or not str(value).strip():
        return default
    try:
        number = float(str(value).strip().replace(",", "."))
    except ValueError:
        raise ValueError(f"Valor numérico inválido para {field}: {value!r}.") from None
    if not math.isfinite(number):  # inf, -inf, nan, 1e400
        raise ValueError(f"Valor numérico inválido para {field}: {value!r}.")
    return number


def parse_int(value: str | None, default: int, field: str) -> int:
    return int(round(parse_float(value, default, field)))


def _too_large(limit: int) -> HTTPException:
    mb = limit / (1024 * 1024)
    return HTTPException(413, f"Arquivo grande demais (limite de {mb:g} MB).")


def read_upload(upload: UploadFile, limit: int) -> bytes:
    """Lê o upload em blocos; aborta com 413 se passar de `limit` bytes."""
    if upload.size is not None and upload.size > limit:
        raise _too_large(limit)
    buf = bytearray()
    upload.file.seek(0)
    while True:
        chunk = upload.file.read(CHUNK_SIZE)
        if not chunk:
            break
        buf.extend(chunk)
        if len(buf) > limit:
            raise _too_large(limit)
    if not buf:
        raise ValueError("Arquivo vazio.")
    return bytes(buf)


def spool_upload(upload: UploadFile, limit: int) -> IO[bytes]:
    """Copia o upload para um arquivo temporário próprio (sem guardar tudo na RAM).

    Mesmas regras de `read_upload`: 413 acima de `limit`, ValueError se vazio.
    """
    if upload.size is not None and upload.size > limit:
        raise _too_large(limit)
    out = tempfile.TemporaryFile()  # noqa: SIM115 (devolvido aberto ao chamador)
    try:
        total = 0
        upload.file.seek(0)
        while True:
            chunk = upload.file.read(CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                raise _too_large(limit)
            out.write(chunk)
        if total == 0:
            raise ValueError("Arquivo vazio.")
        out.seek(0)
        return out
    except BaseException:
        out.close()
        raise


def is_pdf(data: bytes, filename: str | None = None) -> bool:
    """Detecta PDF pela assinatura %PDF- (ou pela extensão)."""
    return b"%PDF-" in data[:1024] or (filename or "").lower().endswith(".pdf")


def _check_not_pdf_for_image(upload: UploadFile) -> None:
    """Validação leve: avisa se mandaram PDF para uma rota de imagem."""
    name = (upload.filename or "").lower()
    if upload.content_type == "application/pdf" or name.endswith(".pdf"):
        raise InvalidImageError("Este arquivo é um PDF. Use a aba PDF para lê-lo.")


def _data_url_png(png: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


def _ndjson(obj: dict[str, Any]) -> bytes:
    return (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")


def _error_message(exc: BaseException) -> str:
    if isinstance(exc, ModelsMissingError):
        return str(exc) or MSG_OCR_MISSING
    if isinstance(exc, (LttsError, ValueError, LookupError)) and str(exc):
        return str(exc)
    logger.exception("Erro inesperado", exc_info=exc)
    return MSG_UNEXPECTED


def _stream(gen: Iterator[bytes]) -> StreamingResponse:
    return StreamingResponse(gen, media_type=NDJSON, headers={"X-Content-Type-Options": "nosniff"})


def preprocess_options(
    mode: str | None,
    alpha: str | None,
    beta: str | None,
    threshold: str | None,
    binarize: str | None,
    deskew: str | None,
) -> preprocess.PreprocessOptions:
    """Converte os campos de formulário de pré-processamento em PreprocessOptions."""
    return preprocess.options_from_form(
        (mode or "auto").strip().lower(),
        alpha,
        beta,
        threshold,
        parse_bool(binarize, False, "binarize"),
        parse_bool(deskew, True, "deskew"),
    )


class TtsRequest(BaseModel):
    text: str
    voice: str | None = None
    speed: float = 1.0


def synthesize_request(req: TtsRequest) -> bytes:
    """Valida o pedido de TTS e sintetiza o WAV (compartilhado por /api/tts e host-audio)."""
    text = req.text.strip()
    if not text:
        raise ValueError("Não há texto para ler.")
    if len(text) > config.MAX_TTS_CHARS:
        raise HTTPException(
            413, f"Texto longo demais (limite de {config.MAX_TTS_CHARS} caracteres)."
        )
    voice = (req.voice or "").strip() or config.DEFAULT_VOICE_ID
    if voice not in config.VOICES_BY_ID:
        raise VoiceNotFoundError(f"Voz não encontrada: {voice}.")
    return get_tts_engine().synthesize(text, voice_id=voice, speed=req.speed)


# --------------------------------------------------------------------------- middleware


class NoStoreApiMiddleware:
    """Adiciona Cache-Control: no-store às respostas de /api (ASGI puro, ok com streams)."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not scope.get("path", "").startswith("/api"):
            await self.app(scope, receive, send)
            return

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = [(k, v) for k, v in message.get("headers", []) if k != b"cache-control"]
                headers.append((b"cache-control", b"no-store"))
                message["headers"] = headers
            await send(message)

        await self.app(scope, receive, send_wrapper)


def _host_name(host_header: str) -> str:
    """Nome do host sem a porta ("[::1]:8000" -> "::1", "localhost:8000" -> "localhost")."""
    host = host_header.strip().lower()
    if host.startswith("["):
        end = host.find("]")
        return host[1:end] if end != -1 else host
    return host.rsplit(":", 1)[0] if host.count(":") == 1 else host


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", []):
        if key == name:
            return value.decode("latin-1")
    return None


async def _send_json(send: Send, status: int, detail: str) -> None:
    body = json.dumps({"detail": detail}, ensure_ascii=False).encode("utf-8")
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode("ascii")),
                (b"cache-control", b"no-store"),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


def is_loopback(ip: str | None) -> bool:
    """True se o IP do socket é loopback (127.0.0.0/8, ::1 ou ::ffff:127.x)."""
    if not ip:
        return False
    try:
        addr = ipaddress.ip_address(ip.split("%", 1)[0])
    except ValueError:
        return False
    mapped = getattr(addr, "ipv4_mapped", None)
    return bool(addr.is_loopback or (mapped is not None and mapped.is_loopback))


def _client_ip(scope: Scope) -> str | None:
    client = scope.get("client")
    return client[0] if client else None


def client_is_local(scope: Scope) -> bool:
    """Cliente no próprio PC. Não há proxy reverso, então o IP do socket é confiável."""
    return is_loopback(_client_ip(scope))


def _cookie(scope: Scope, name: str) -> str | None:
    """Valor de um cookie (parser tolerante; ignora pares malformados)."""
    for key, value in scope.get("headers", []):
        if key != b"cookie":
            continue
        for part in value.decode("latin-1").split(";"):
            k, sep, v = part.strip().partition("=")
            if sep and k == name:
                return v.strip().strip('"')
    return None


def client_authorized(
    scope: Scope, lan: bool, allow_remote: bool, pairing: PairingManager | None
) -> bool:
    """True se o cliente pode usar as rotas protegidas: local, pareado (LAN) ou legado
    (--allow-remote sem modo LAN)."""
    if client_is_local(scope):
        return True
    if not lan:
        return allow_remote
    return pairing is not None and pairing.validate_session(_cookie(scope, SESSION_COOKIE))


async def _send_empty(send: Send, status: int, headers: list[tuple[bytes, bytes]]) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [(b"content-length", b"0"), (b"cache-control", b"no-store"), *headers],
        }
    )
    await send({"type": "http.response.body", "body": b""})


class LocalOnlyMiddleware:
    """Protege o servidor contra outros sites abertos no navegador e contra a rede.

    - Cliente remoto (IP do socket não é loopback) só é aceito no modo LAN (ou com o antigo
      --allow-remote); sem isso -> 403.
    - Host precisa ser 127.0.0.1, localhost ou [::1] (bloqueia DNS rebinding); no modo LAN
      também os IPs locais da máquina, `hostname` e `hostname.local`. Só o antigo
      --allow-remote SEM modo LAN deixa de filtrar o Host; no modo LAN o filtro vale sempre
      (senão um site aberto no PC leria o token/PIN de /api/pairing por DNS rebinding).
    - Requisições que alteram estado (POST etc.) com cabeçalho Origin só são aceitas se o
      Origin for o próprio servidor (bloqueia CSRF).
    - Modo LAN: aparelho remoto sem cookie de sessão válido só acessa as rotas públicas
      (pareamento, estáticos, health); /api/* -> 401 e páginas -> 303 para /pair. Com
      sessão válida, o cookie é reenviado no máx. uma vez por dia, para que ele expire 7
      dias após o último uso (como a sessão) e não 7 dias após o pareamento.
    """

    def __init__(
        self,
        app: ASGIApp,
        allow_remote: bool = False,
        lan: bool = False,
        lan_hosts: Iterable[str] = (),
        pairing: PairingManager | None = None,
    ) -> None:
        self.app = app
        self.allow_remote = allow_remote
        self.lan = lan
        self.allowed_hosts = LOCAL_HOSTNAMES | frozenset(h.lower() for h in lan_hosts if h)
        self.pairing = pairing

    def authorized(self, scope: Scope) -> bool:
        return client_authorized(scope, self.lan, self.allow_remote, self.pairing)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        local = client_is_local(scope)
        if not local and not (self.lan or self.allow_remote):
            await _send_json(send, 403, MSG_REMOTE_DISABLED)
            return
        host = _header(scope, b"host") or ""
        check_host = self.lan or not self.allow_remote
        if check_host and _host_name(host) not in self.allowed_hosts:
            await _send_json(send, 400, "Endereço (Host) não permitido. Acesse pelo 127.0.0.1.")
            return
        method = scope.get("method", "GET")
        if method not in ("GET", "HEAD", "OPTIONS"):
            origin = _header(scope, b"origin")
            scheme = scope.get("scheme", "http")
            if origin is not None and origin.strip().lower() != f"{scheme}://{host}".lower():
                await _send_json(send, 403, "Requisição de outra origem recusada.")
                return
        path = scope.get("path", "")
        if not local and (path == "/api/pairing" or path.startswith("/api/pairing/")):
            await _send_json(send, 403, MSG_LOCAL_ONLY)
            return
        needs_session = self.lan and not local and not self._is_public(method, path)
        if needs_session and not self.authorized(scope):
            if path.startswith("/api") or method not in ("GET", "HEAD"):
                await _send_json(send, 401, MSG_NOT_PAIRED)
            else:
                await _send_empty(send, 303, [(b"location", b"/pair")])
            return
        if self.lan and not local and self.pairing is not None and scope.get("scheme") == "https":
            sid = _cookie(scope, SESSION_COOKIE)
            if sid and self.pairing.cookie_refresh_due(sid):
                send = _with_cookie(send, _session_cookie(sid))
        await self.app(scope, receive, send)

    @staticmethod
    def _is_public(method: str, path: str) -> bool:
        if method in ("GET", "HEAD"):
            return path in PUBLIC_GET_PATHS or path.startswith("/static/")
        return method == "POST" and path in PUBLIC_POST_PATHS


def _with_cookie(send: Send, cookie: str) -> Send:
    """Envolve `send` para acrescentar um Set-Cookie à resposta."""

    async def wrapper(message: Message) -> None:
        if message["type"] == "http.response.start":
            headers = list(message.get("headers", []))
            headers.append((b"set-cookie", cookie.encode("latin-1")))
            message["headers"] = headers
        await send(message)

    return wrapper


class _BodyTooLarge(Exception):
    pass


def body_limit_for(path: str) -> int:
    """Tamanho máximo do corpo aceito para cada rota."""
    if path in ("/api/ocr", "/api/preview"):
        return config.MAX_IMAGE_BYTES + MULTIPART_OVERHEAD
    if path == "/api/pdf":
        return config.MAX_PDF_BYTES + MULTIPART_OVERHEAD
    if path == "/api/batch":
        return MAX_BATCH_BYTES + MULTIPART_OVERHEAD
    return MAX_JSON_BYTES


class BodyLimitMiddleware:
    """Recusa com 413 corpos grandes demais ANTES de gravá-los no disco temporário.

    Confere o Content-Length e também conta os bytes recebidos (envio em blocos/chunked).
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = body_limit_for(scope.get("path", ""))
        detail = f"Requisição grande demais (limite de {limit / (1024 * 1024):g} MB)."
        length = _header(scope, b"content-length")
        if length is not None and length.strip().isdigit() and int(length) > limit:
            await _send_json(send, 413, detail)
            return

        received = 0
        exceeded = False
        started = False

        async def limited_receive() -> Message:
            nonlocal received, exceeded
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    exceeded = True
                    raise _BodyTooLarge
            return message

        async def guarded_send(message: Message) -> None:
            nonlocal started
            if exceeded:  # descarta a resposta do app (erro de parse) e manda o 413
                return
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        with contextlib.suppress(_BodyTooLarge):
            await self.app(scope, limited_receive, guarded_send)
        if exceeded and not started:
            await _send_json(send, 413, detail)


# --------------------------------------------------------------------------- app


def _json_error(status: int, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status)


def _register_handlers(app: FastAPI) -> None:
    @app.exception_handler(ModelsMissingError)
    async def _models_missing(_: Request, exc: ModelsMissingError) -> JSONResponse:
        return _json_error(503, str(exc) or MSG_OCR_MISSING)

    @app.exception_handler(InvalidImageError)
    async def _invalid_image(_: Request, exc: InvalidImageError) -> JSONResponse:
        return _json_error(400, str(exc) or "Não foi possível ler a imagem enviada.")

    @app.exception_handler(InvalidPdfError)
    async def _invalid_pdf(_: Request, exc: InvalidPdfError) -> JSONResponse:
        return _json_error(400, str(exc) or "Não foi possível ler o PDF enviado.")

    @app.exception_handler(VoiceNotFoundError)
    async def _voice_not_found(_: Request, exc: VoiceNotFoundError) -> JSONResponse:
        return _json_error(404, str(exc) or "Voz não encontrada.")

    @app.exception_handler(ValueError)
    async def _value_error(_: Request, exc: ValueError) -> JSONResponse:
        return _json_error(400, str(exc) or "Requisição inválida.")

    @app.exception_handler(LttsError)
    async def _ltts_error(_: Request, exc: LttsError) -> JSONResponse:
        return _json_error(500, str(exc) or "Erro interno do LTTS.")

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        fields = sorted({".".join(str(p) for p in e.get("loc", ())[1:]) for e in exc.errors()})
        extra = f" ({', '.join(f for f in fields if f)})" if any(fields) else ""
        return _json_error(422, f"Dados inválidos ou ausentes na requisição{extra}.")


def _lan_port() -> int:
    """Porta HTTPS do modo LAN (LTTS_LAN_PORT, definido por `python -m ltts --lan-port`)."""
    value = os.environ.get("LTTS_LAN_PORT", "").strip()
    return int(value) if value.isdigit() else config.LAN_PORT


@functools.lru_cache(maxsize=16)
def qr_svg(url: str) -> str:
    """QR code de `url` como SVG (sem declaração XML, com xmlns e fundo branco)."""
    import segno

    buf = io.BytesIO()
    segno.make(url, error="m").save(
        buf,
        kind="svg",
        scale=6,
        border=2,
        xmldecl=False,
        svgns=True,
        nl=False,
        svgclass=None,
        lineclass=None,
        dark="#000",
        light="#fff",
    )
    return buf.getvalue().decode("utf-8")


def _session_cookie(sid: str) -> str:
    return (
        f"{SESSION_COOKIE}={sid}; HttpOnly; Secure; SameSite=Strict; Path=/; "
        f"Max-Age={COOKIE_MAX_AGE_S}"
    )


class PairRequest(BaseModel):
    pin: str


def create_app(
    allow_remote: bool | None = None,
    *,
    lan: bool | None = None,
    lan_hosts: Iterable[str] | None = None,
    hostname: str | None = None,
    pairing: PairingManager | None = None,
) -> FastAPI:
    """Cria a aplicação FastAPI (sem acessar a rede nem carregar modelos).

    `allow_remote=None` lê LTTS_ALLOW_REMOTE (definido por `python -m ltts --allow-remote`).
    `lan=None` lê LTTS_LAN (`python -m ltts --lan`). `lan_hosts`/`hostname` (IPs e nome
    desta máquina aceitos no Host no modo LAN) e `pairing` podem ser injetados nos testes.
    """
    if allow_remote is None:
        allow_remote = os.environ.get("LTTS_ALLOW_REMOTE", "0") == "1"
    if lan is None:
        lan = os.environ.get("LTTS_LAN", "0") == "1"
    manager = pairing if pairing is not None else get_pairing()
    ips: list[str] = []
    extra_hosts: list[str] = []
    if lan:
        if lan_hosts is None:
            from ltts import net

            try:
                lan_hosts = net.local_ipv4_addresses()
            except OSError:
                logger.warning("Não foi possível listar os IPs locais.", exc_info=True)
                lan_hosts = []
        ips = list(dict.fromkeys(lan_hosts))
        if hostname is None:
            try:
                hostname = socket.gethostname()
            except OSError:
                hostname = ""
        name = (hostname or "").strip().lower().rstrip(".")
        extra_hosts = [*ips, *([name, f"{name}.local"] if name else [])]

    app = FastAPI(title="LTTS", version=__version__, docs_url=None, redoc_url=None)
    app.state.lan = lan
    app.state.pairing = manager
    # O último adicionado é o mais externo: NoStore > LocalOnly > BodyLimit > app.
    app.add_middleware(BodyLimitMiddleware)
    app.add_middleware(
        LocalOnlyMiddleware,
        allow_remote=allow_remote,
        lan=lan,
        lan_hosts=extra_hosts,
        pairing=manager,
    )
    app.add_middleware(NoStoreApiMiddleware)
    _register_handlers(app)
    app.mount("/static", StaticFiles(directory=config.STATIC_DIR, check_dir=False), name="static")

    @app.get("/", include_in_schema=False)
    def index() -> Response:
        page = config.STATIC_DIR / "index.html"
        if not page.is_file():
            return HTMLResponse(
                "<h1>LTTS</h1><p>Interface não encontrada (ltts/static/index.html).</p>",
                status_code=404,
            )
        return FileResponse(page, media_type="text/html", headers={"Cache-Control": "no-cache"})

    @app.get("/api/health")
    def health(request: Request) -> dict[str, Any]:
        return {
            "status": "ok",
            "version": __version__,
            "ocr_models": ocr_models_available(),
            "voices_available": tts.available_voice_ids(),
            "client_is_local": client_is_local(request.scope),
            "lan": lan,
            "host_audio": host_audio.available(),
            "paired": client_authorized(request.scope, lan, allow_remote, manager),
        }

    # ------------------------------------------------------------------ pareamento

    def is_https(request: Request) -> bool:
        return request.scope.get("scheme") == "https"

    @app.get("/pair", include_in_schema=False)
    def pair_page(request: Request, token: str | None = None) -> Response:
        no_cache = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
        if token and manager.check_token(token):
            resp = RedirectResponse("/", status_code=303, headers=no_cache)
            if is_https(request):
                resp.headers.append("set-cookie", _session_cookie(manager.create_session()))
            return resp
        page = config.STATIC_DIR / "pair.html"
        if not page.is_file():
            return HTMLResponse(
                "<h1>LTTS</h1><p>Página de pareamento não encontrada (ltts/static/pair.html).</p>",
                status_code=404,
                headers=no_cache,
            )
        return FileResponse(page, media_type="text/html", headers=no_cache)

    @app.post("/api/pair")
    def pair_with_pin(req: PairRequest, request: Request) -> Response:
        ip = request.client.host if request.client else ""
        try:
            ok = manager.check_pin(req.pin, ip)
        except PairingLockedError as exc:
            return JSONResponse(
                {"detail": str(exc), "retry_after": exc.seconds},
                status_code=429,
                headers={"Retry-After": str(exc.seconds)},
            )
        if not ok:
            return _json_error(401, "PIN incorreto. Confira o número mostrado no computador.")
        resp = JSONResponse({"ok": True})
        if is_https(request):
            resp.headers.append("set-cookie", _session_cookie(manager.create_session()))
        return resp

    def pairing_info(request: Request) -> dict[str, Any]:
        if not client_is_local(request.scope):
            raise HTTPException(403, MSG_LOCAL_ONLY)
        info = manager.info()
        port = _lan_port()
        urls = []
        if lan:
            for ip in ips:
                url = f"https://{ip}:{port}/pair?token={info['token']}"
                urls.append({"ip": ip, "url": url, "qr_svg": qr_svg(url)})
        return {
            "enabled": lan,
            "lan_port": port,
            "ips": list(ips),
            "urls": urls,
            "pin": info["pin"] if lan else None,
            "sessions": info["sessions"],
            "cert_url": f"/{CERT_DER_NAME}",
        }

    @app.get("/api/pairing")
    def get_pairing_info(request: Request) -> dict[str, Any]:
        return pairing_info(request)

    @app.post("/api/pairing/reset")
    def reset_pairing(request: Request) -> dict[str, Any]:
        if not client_is_local(request.scope):
            raise HTTPException(403, MSG_LOCAL_ONLY)
        manager.reset()
        return pairing_info(request)

    @app.get(f"/{CERT_DER_NAME}", include_in_schema=False)
    def certificate() -> Response:
        cert = config.CERT_DIR / CERT_DER_NAME
        if not lan or not cert.is_file():
            return _json_error(404, "Certificado não disponível (inicie com start-lan.bat).")
        return FileResponse(
            cert,
            media_type="application/x-x509-ca-cert",
            filename=CERT_DER_NAME,
            headers={"Cache-Control": "no-cache"},
        )

    # ------------------------------------------------------------------ áudio no PC

    @app.post("/api/host-audio/play", status_code=202, response_model=None)
    def host_audio_play(req: TtsRequest) -> dict[str, Any] | JSONResponse:
        if not host_audio.available():
            raise HTTPException(501, MSG_HOST_AUDIO_UNAVAILABLE)
        # A geração é registrada ANTES da síntese (que pode levar segundos): um "Parar" ou
        # um pedido mais novo nesse intervalo cancela este, e nada toca depois do Parar.
        generation = host_audio.begin()
        wav = synthesize_request(req)
        try:
            duration = host_audio.play(wav, generation=generation)
        except RuntimeError as exc:
            logger.exception("Falha ao tocar áudio no PC")
            raise HTTPException(500, "Não foi possível tocar o áudio no computador.") from exc
        if duration is None:
            return JSONResponse({"ok": False, "cancelled": True, "duration_s": 0})
        return {"ok": True, "duration_s": round(duration, 3)}

    @app.post("/api/host-audio/stop")
    def host_audio_stop() -> dict[str, Any]:
        if not host_audio.available():
            raise HTTPException(501, MSG_HOST_AUDIO_UNAVAILABLE)
        host_audio.stop()
        return {"ok": True}

    @app.get("/api/config")
    def get_config() -> dict[str, Any]:
        return {
            "ocr_languages": [
                {"code": code, "name": name} for code, name in config.OCR_LANGUAGES.items()
            ],
            "default_ocr_languages": list(config.DEFAULT_OCR_LANGUAGES),
            "voices": [v.to_dict() for v in tts.list_voices()],
            "default_voice": config.DEFAULT_VOICE_ID,
            "limits": {
                "max_image_mb": config.MAX_IMAGE_BYTES // (1024 * 1024),
                "max_pdf_mb": config.MAX_PDF_BYTES // (1024 * 1024),
                "max_batch_files": config.MAX_BATCH_FILES,
                "max_batch_mb": MAX_BATCH_BYTES // (1024 * 1024),
                "max_tts_chars": config.MAX_TTS_CHARS,
            },
        }

    @app.post("/api/ocr")
    def ocr_image(
        file: Annotated[UploadFile, File()],
        languages: str | None = Form(None),
        mode: str = Form("auto"),
        alpha: str | None = Form(None),
        beta: str | None = Form(None),
        threshold: str | None = Form(None),
        binarize: str | None = Form(None),
        deskew: str | None = Form(None),
        min_confidence: str | None = Form(None),
        preview: str | None = Form(None),
    ) -> dict[str, Any]:
        opts = preprocess_options(mode, alpha, beta, threshold, binarize, deskew)
        want_preview = parse_bool(preview, False, "preview")
        min_conf = min(max(parse_float(min_confidence, 0.25, "min_confidence"), 0.0), 1.0)
        _check_not_pdf_for_image(file)
        data = read_upload(file, config.MAX_IMAGE_BYTES)
        langs = ocr.normalize_languages(languages)
        with _heavy_slots:
            img = preprocess.decode_image(data)
            del data
            if not ocr_models_available():
                raise ModelsMissingError(MSG_OCR_MISSING)
            processed = preprocess.preprocess(img, opts)
            del img
            result = get_ocr_engine(langs).read(processed, min_confidence=min_conf)
            out = result.to_dict()
            if want_preview:
                out["preview"] = _data_url_png(preprocess.encode_png(processed))
        return out

    @app.post("/api/preview")
    def preview_image(
        file: Annotated[UploadFile, File()],
        mode: str = Form("auto"),
        alpha: str | None = Form(None),
        beta: str | None = Form(None),
        threshold: str | None = Form(None),
        binarize: str | None = Form(None),
        deskew: str | None = Form(None),
    ) -> Response:
        opts = preprocess_options(mode, alpha, beta, threshold, binarize, deskew)
        _check_not_pdf_for_image(file)
        data = read_upload(file, config.MAX_IMAGE_BYTES)
        with _heavy_slots:
            img = preprocess.decode_image(data)
            del data
            png = preprocess.encode_png(preprocess.preprocess(img, opts))
        return Response(png, media_type="image/png")

    @app.post("/api/tts")
    def synthesize(req: TtsRequest) -> Response:
        wav = synthesize_request(req)
        return Response(
            wav,
            media_type="audio/wav",
            headers={"Content-Disposition": 'inline; filename="ltts.wav"'},
        )

    @app.post("/api/pdf")
    def read_pdf(
        file: Annotated[UploadFile, File()],
        languages: str | None = Form(None),
        mode: str = Form("auto"),
        alpha: str | None = Form(None),
        beta: str | None = Form(None),
        threshold: str | None = Form(None),
        binarize: str | None = Form(None),
        deskew: str | None = Form(None),
        force_ocr: str | None = Form(None),
        dpi: str | None = Form(None),
    ) -> StreamingResponse:
        opts = preprocess_options(mode, alpha, beta, threshold, binarize, deskew)
        force = parse_bool(force_ocr, False, "force_ocr")
        dpi_value = min(max(parse_int(dpi, 200, "dpi"), 72), 400)
        langs = ocr.normalize_languages(languages)
        data = read_upload(file, config.MAX_PDF_BYTES)
        if b"%PDF-" not in data[:1024]:
            raise InvalidPdfError("O arquivo enviado não parece ser um PDF.")
        pages = min(pdf.count_pages(data), config.MAX_PDF_PAGES)
        if force and not ocr_models_available():
            raise ModelsMissingError(MSG_OCR_MISSING)

        def gen() -> Iterator[bytes]:
            yield _ndjson({"type": "meta", "pages": pages})
            texts: list[str] = []
            pages_iter = pdf.iter_pages(
                data,
                ocr=_LazyOcr(langs),
                preprocess_options=opts,
                dpi=dpi_value,
                force_ocr=force,
                max_pages=config.MAX_PDF_PAGES,
            )
            try:
                # closing(): se o cliente desconectar, o documento é fechado aqui (com o lock
                # do PDFium) e não pelo coletor de lixo em uma thread qualquer.
                with contextlib.closing(pages_iter):
                    for page in pages_iter:
                        texts.append(page.text)
                        yield _ndjson({"type": "page", **page.to_dict()})
            except Exception as exc:  # erro no meio do stream vira evento
                yield _ndjson({"type": "error", "message": _error_message(exc)})
                return
            yield _ndjson({"type": "done", "text": "\n\n".join(texts)})

        return _stream(gen())

    @app.post("/api/batch")
    def batch(
        files: Annotated[list[UploadFile], File()],
        languages: str | None = Form(None),
        mode: str = Form("auto"),
        alpha: str | None = Form(None),
        beta: str | None = Form(None),
        threshold: str | None = Form(None),
        binarize: str | None = Form(None),
        deskew: str | None = Form(None),
        min_confidence: str | None = Form(None),
        force_ocr: str | None = Form(None),
        dpi: str | None = Form(None),
    ) -> StreamingResponse:
        opts = preprocess_options(mode, alpha, beta, threshold, binarize, deskew)
        force = parse_bool(force_ocr, False, "force_ocr")
        dpi_value = min(max(parse_int(dpi, 200, "dpi"), 72), 400)
        min_conf = min(max(parse_float(min_confidence, 0.25, "min_confidence"), 0.0), 1.0)
        langs = ocr.normalize_languages(languages)
        if not files:
            raise ValueError("Nenhum arquivo enviado.")
        if len(files) > config.MAX_BATCH_FILES:
            raise HTTPException(
                413, f"Arquivos demais no lote (máximo de {config.MAX_BATCH_FILES})."
            )

        # Copia cada arquivo para um temporário próprio antes do stream (os uploads são
        # fechados ao fim da requisição); assim o lote não fica inteiro na RAM.
        entries: list[tuple[str, IO[bytes] | None, bool, str | None]] = []

        def close_entries() -> None:
            for _, spooled, _, _ in entries:
                if spooled is not None:
                    spooled.close()

        try:
            for i, up in enumerate(files):
                name = up.filename or f"arquivo_{i + 1}"
                head = up.file.read(1024)
                up.file.seek(0)
                pdf_file = is_pdf(head, name)
                limit = config.MAX_PDF_BYTES if pdf_file else config.MAX_IMAGE_BYTES
                try:
                    spooled = spool_upload(up, limit)
                except ValueError as exc:  # arquivo vazio: erro só desse item
                    entries.append((name, None, pdf_file, str(exc)))
                    continue
                except HTTPException as exc:  # grande demais: erro só desse item
                    if exc.status_code != 413:
                        raise
                    entries.append((name, None, pdf_file, str(exc.detail)))
                    continue
                entries.append((name, spooled, pdf_file, None))

            needs_ocr_now = force or any(d is not None and not p for _, d, p, _ in entries)
            if needs_ocr_now and entries and not ocr_models_available():
                raise ModelsMissingError(MSG_OCR_MISSING)
        except BaseException:
            close_entries()
            raise

        def image_item(name: str, data: bytes) -> dict[str, Any]:
            with _heavy_slots:
                img = preprocess.decode_image(data)
                processed = preprocess.preprocess(img, opts)
                del img
                result = _LazyOcr(langs).read(processed, min_confidence=min_conf)
            return {
                "type": "item",
                "file": name,
                "page": None,
                "text": result.text,
                "text_type": result.text_type,
                "source": "ocr",
            }

        def gen() -> Iterator[bytes]:
            try:
                yield _ndjson({"type": "meta", "files": len(entries)})
                for name, spooled, pdf_file, error in entries:
                    if spooled is None:
                        yield _ndjson({"type": "error", "file": name, "message": error})
                        continue
                    try:
                        data = spooled.read()
                        spooled.close()
                        if not pdf_file:
                            item = image_item(name, data)
                            del data
                            yield _ndjson(item)
                            continue
                        pages_iter = pdf.iter_pages(
                            data,
                            ocr=_LazyOcr(langs),
                            preprocess_options=opts,
                            dpi=dpi_value,
                            force_ocr=force,
                            max_pages=config.MAX_PDF_PAGES,
                        )
                        del data
                        with contextlib.closing(pages_iter):
                            for page in pages_iter:
                                yield _ndjson(
                                    {
                                        "type": "item",
                                        "file": name,
                                        "page": page.index + 1,
                                        "text": page.text,
                                        "text_type": ocr.classify_text(page.text),
                                        "source": page.source,
                                    }
                                )
                    except Exception as exc:  # erro por arquivo não interrompe o lote
                        message = _error_message(exc)
                        yield _ndjson({"type": "error", "file": name, "message": message})
                yield _ndjson({"type": "done"})
            finally:
                close_entries()

        return _stream(gen())

    return app


app = create_app()
