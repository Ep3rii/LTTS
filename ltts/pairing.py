"""Pareamento de aparelhos da rede local (modo celular): token do QR code, PIN e sessões.

Tudo fica em memória e vale até o servidor reiniciar. Thread-safe.
"""

from __future__ import annotations

import hmac
import logging
import math
import secrets
import sys
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass

logger = logging.getLogger("ltts.pairing")

PIN_DIGITS = 6
MAX_SESSIONS = 20
SESSION_TTL_S = 7 * 24 * 3600
"""Sessão expira após 7 dias sem uso."""
COOKIE_MAX_AGE_S = SESSION_TTL_S
COOKIE_REFRESH_S = 24 * 3600
"""O cookie de uma sessão em uso é reenviado (novo Max-Age) no máx. uma vez por dia."""
MAX_FAILURES_PER_IP = 5
LOCK_BASE_S = 60
LOCK_MAX_S = 3600
GLOBAL_MAX_FAILURES = 30
GLOBAL_WINDOW_S = 600
"""Global: GLOBAL_MAX_FAILURES erros em GLOBAL_WINDOW_S -> PIN trocado e TODO pareamento por
PIN suspenso por LOCK_BASE_S (dobrando a cada vez, máx. LOCK_MAX_S). O QR code continua
valendo. Isso freia quem troca de IP a cada 5 tentativas (aliases na mesma rede)."""
IP_STATE_TTL_S = 24 * 3600
"""Histórico de erros de um IP é esquecido após 24 h sem tentativas (e sem bloqueio ativo)."""
MAX_IP_STATES = 4096


class PairingLockedError(Exception):
    """Muitas tentativas de PIN erradas deste IP; tente de novo após `seconds`."""

    def __init__(self, seconds: int) -> None:
        self.seconds = max(1, int(seconds))
        super().__init__(
            f"Muitas tentativas erradas. Aguarde {self.seconds} s para tentar de novo."
        )


@dataclass
class _Session:
    created: float
    last_used: float
    cookie_sent: float = 0.0
    """Quando o cookie (Max-Age) foi enviado ao aparelho pela última vez."""


@dataclass
class _IpState:
    failures: int = 0
    locks: int = 0
    locked_until: float = 0.0
    last: float = 0.0


def _new_token() -> str:
    return secrets.token_urlsafe(24)


def _new_pin() -> str:
    return f"{secrets.randbelow(10**PIN_DIGITS):0{PIN_DIGITS}d}"


def _same(a: str, b: str) -> bool:
    """Comparação em tempo constante (independe de onde as strings diferem)."""
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


class PairingManager:
    """Token/PIN de pareamento, sessões e limite de tentativas de PIN."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._token = _new_token()
        self._pin = _new_pin()
        self._sessions: dict[str, _Session] = {}
        self._ips: dict[str, _IpState] = {}
        self._global_failures: deque[float] = deque()
        self._global_locked_until = 0.0
        self._global_locks = 0

    # ------------------------------------------------------------------ token / PIN

    def check_token(self, token: str | None) -> bool:
        if not isinstance(token, str) or not token:
            return False
        with self._lock:
            return _same(token, self._token)

    def check_pin(self, pin: str | None, client_ip: str) -> bool:
        """Confere o PIN aplicando o limite de tentativas por IP.

        Levanta PairingLockedError se o IP está bloqueado (ou acabou de ser, no 5º erro).
        """
        candidate = "".join(pin.split()) if isinstance(pin, str) else ""
        with self._lock:
            now = self._clock()
            self._prune_ips(now, keep=client_ip)
            state = self._ips.get(client_ip)
            if state is not None and state.locked_until > now:
                raise PairingLockedError(math.ceil(state.locked_until - now))
            if self._global_locked_until > now:  # muitas tentativas na rede toda
                raise PairingLockedError(math.ceil(self._global_locked_until - now))
            if candidate and _same(candidate, self._pin):
                self._ips.pop(client_ip, None)
                return True

            if state is None:
                if len(self._ips) >= MAX_IP_STATES:
                    # Tabela cheia só de IPs bloqueados (nunca são descartados antes da
                    # hora): recusa IPs novos em vez de esquecer um bloqueio.
                    raise PairingLockedError(LOCK_BASE_S)
                state = self._ips[client_ip] = _IpState()
            state.failures += 1
            state.last = now
            global_lock = self._register_global_failure(now)
            if state.failures >= MAX_FAILURES_PER_IP:
                seconds = min(LOCK_BASE_S * 2**state.locks, LOCK_MAX_S)
                state.locks += 1
                state.failures = 0
                state.locked_until = now + seconds
                raise PairingLockedError(max(seconds, global_lock))
            if global_lock:
                raise PairingLockedError(global_lock)
            return False

    def _register_global_failure(self, now: float) -> int:
        """Conta um erro na janela global. Ao atingir o limite, troca o PIN e suspende o
        pareamento por PIN; devolve os segundos da suspensão (0 se não atingiu)."""
        failures = self._global_failures
        failures.append(now)
        while failures and now - failures[0] > GLOBAL_WINDOW_S:
            failures.popleft()
        if len(failures) < GLOBAL_MAX_FAILURES:
            return 0
        failures.clear()
        self._pin = _new_pin()
        seconds = min(LOCK_BASE_S * 2**self._global_locks, LOCK_MAX_S)
        self._global_locks += 1
        self._global_locked_until = now + seconds
        message = (
            f"[LTTS] AVISO: {GLOBAL_MAX_FAILURES} tentativas de PIN erradas em "
            f"{GLOBAL_WINDOW_S // 60} min. Por segurança, o PIN foi trocado e o pareamento "
            f"por PIN fica suspenso por {seconds} s (o QR code continua valendo). "
            f"Novo PIN: {self._pin}"
        )
        logger.warning("PIN trocado após muitas tentativas erradas.")
        print(message, file=sys.stderr, flush=True)
        return seconds

    def _prune_ips(self, now: float, keep: str) -> None:
        stale = [
            ip
            for ip, st in self._ips.items()
            if st.locked_until <= now and now - st.last > IP_STATE_TTL_S
        ]
        for ip in stale:
            del self._ips[ip]
        if len(self._ips) >= MAX_IP_STATES:
            # Limita a memória descartando os mais antigos, mas NUNCA um IP ainda bloqueado
            # (senão bastaria tentar de muitos IPs para apagar o bloqueio de um deles).
            unlocked = [
                (ip, st)
                for ip, st in self._ips.items()
                if st.locked_until <= now and ip != keep  # `keep`: o IP desta tentativa
            ]
            excess = len(self._ips) - MAX_IP_STATES + 1  # +1: espaço para um IP novo
            for ip, _ in sorted(unlocked, key=lambda kv: kv[1].last)[:excess]:
                del self._ips[ip]

    # ------------------------------------------------------------------ sessões

    def create_session(self) -> str:
        """Cria uma sessão (no máx. MAX_SESSIONS; descarta a usada há mais tempo)."""
        sid = secrets.token_urlsafe(32)
        with self._lock:
            now = self._clock()
            self._prune_sessions(now)
            while len(self._sessions) >= MAX_SESSIONS:
                oldest = min(self._sessions, key=lambda k: self._sessions[k].last_used)
                del self._sessions[oldest]
            self._sessions[sid] = _Session(created=now, last_used=now, cookie_sent=now)
        return sid

    def _find_session(self, sid: str | None, now: float) -> _Session | None:
        if not isinstance(sid, str) or not sid:
            return None
        self._prune_sessions(now)
        found: _Session | None = None
        for key, session in self._sessions.items():  # no máx. 20: tempo constante
            if _same(sid, key):
                found = session
        return found

    def validate_session(self, sid: str | None) -> bool:
        """True se a sessão existe e não expirou (e renova o último uso)."""
        with self._lock:
            now = self._clock()
            session = self._find_session(sid, now)
            if session is None:
                return False
            session.last_used = now
            return True

    def cookie_refresh_due(self, sid: str | None) -> bool:
        """True (e anota o envio) se a sessão é válida e o cookie dela foi enviado há mais
        de COOKIE_REFRESH_S. O servidor então reenvia o Set-Cookie, e a validade do cookie
        no aparelho acompanha a da sessão (7 dias sem uso, e não 7 dias após parear)."""
        with self._lock:
            now = self._clock()
            session = self._find_session(sid, now)
            if session is None or now - session.cookie_sent < COOKIE_REFRESH_S:
                return False
            session.cookie_sent = now
            return True

    def _prune_sessions(self, now: float) -> None:
        expired = [k for k, s in self._sessions.items() if now - s.last_used > SESSION_TTL_S]
        for key in expired:
            del self._sessions[key]

    # ------------------------------------------------------------------ geral

    def reset(self) -> None:
        """Gera novo token e PIN e revoga todas as sessões."""
        with self._lock:
            self._token = _new_token()
            self._pin = _new_pin()
            self._sessions.clear()
            self._global_failures.clear()
            self._global_locked_until = 0.0
            self._global_locks = 0

    def info(self) -> dict[str, object]:
        with self._lock:
            self._prune_sessions(self._clock())
            return {"token": self._token, "pin": self._pin, "sessions": len(self._sessions)}


_singleton: PairingManager | None = None
_singleton_lock = threading.Lock()


def get_pairing() -> PairingManager:
    """Instância única do processo (compartilhada pelos servidores HTTP e HTTPS)."""
    global _singleton
    with _singleton_lock:
        if _singleton is None:
            _singleton = PairingManager()
        return _singleton
