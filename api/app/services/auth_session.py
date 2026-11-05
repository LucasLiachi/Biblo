"""Sessão humana do Biblo (decisão do humano 2026-11-04, opção 1; spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO, fim do documento).

Antes, ``GET /api/session`` entregava o cookie a qualquer programa da máquina ou container da ``ailab_net``. Agora:
- o humano cola o ``SESSION_TOKEN`` (do ``.env``) uma vez; ``POST /api/session`` confere em tempo constante;
- o cookie ``biblo_session`` leva uma **sessão assinada**, não o token: ``v1.<expira>.<nonce>.<hmac>``, com
  HMAC-SHA256 cuja chave deriva do ``SESSION_TOKEN`` (trocar o token derruba todas as sessões);
- tentativas são limitadas por IP e, como o uvicorn confia em ``X-Forwarded-For`` (``--forwarded-allow-ips *``), também
  por um teto global;
- ``DELETE /api/session`` apaga o cookie e revoga o nonce em memória (vale até o fim do processo; depois de reiniciar,
  um cookie copiado continua válido até expirar: limitação aceita para um lab local).

O cabeçalho ``X-Biblo-Token`` com o próprio token continua aceito para scripts do humano (ver ``is_human_request``).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import math
import secrets
import time
from collections import deque

from fastapi import Request

from app.config import settings

COOKIE_NAME = "biblo_session"
COOKIE_PATH = "/api"
SESSION_TTL_SECONDS = 7 * 24 * 3600
VERSION = "v1"

MAX_ATTEMPTS_PER_IP = 5
MAX_ATTEMPTS_GLOBAL = 30
WINDOW_SECONDS = 60.0


def _clock() -> float:
    return time.time()


def _key() -> bytes:
    return hashlib.sha256(b"biblo-session-v1\x00" + settings.SESSION_TOKEN.encode("utf-8")).digest()


def _mac(exp: str, nonce: str) -> str:
    digest = hmac.new(_key(), f"{VERSION}.{exp}.{nonce}".encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


_revoked: dict[str, int] = {}  # nonce → expiração


def issue() -> str:
    exp = str(int(_clock()) + SESSION_TTL_SECONDS)
    nonce = secrets.token_urlsafe(18)
    return f"{VERSION}.{exp}.{nonce}.{_mac(exp, nonce)}"


def _parse(value: str | None) -> tuple[int, str] | None:
    if not value or not settings.SESSION_TOKEN:
        return None
    parts = value.split(".")
    if len(parts) != 4 or parts[0] != VERSION or not parts[1].isdigit():
        return None
    _, exp, nonce, mac = parts
    if not hmac.compare_digest(mac.encode("ascii", "replace"), _mac(exp, nonce).encode("ascii")):
        return None
    if int(exp) <= _clock() or nonce in _revoked:
        return None
    return int(exp), nonce


def is_valid(value: str | None) -> bool:
    return _parse(value) is not None


def revoke(value: str | None) -> None:
    parsed = _parse(value)
    now = _clock()
    for nonce in [n for n, e in _revoked.items() if e <= now]:
        del _revoked[nonce]
    if parsed is not None:
        _revoked[parsed[1]] = parsed[0]


def token_matches(candidate: str | None) -> bool:
    """Compara com o SESSION_TOKEN em tempo constante (bytes, para aceitar qualquer caractere)."""
    if not candidate or not settings.SESSION_TOKEN:
        return False
    return hmac.compare_digest(candidate.encode("utf-8"), settings.SESSION_TOKEN.encode("utf-8"))


def is_human_request(request: Request) -> bool:
    """Ponto único de "esta requisição é do humano?": cookie de sessão emitido pelo login ou X-Biblo-Token."""
    return is_valid(request.cookies.get(COOKIE_NAME)) or token_matches(request.headers.get("x-biblo-token"))


# ── Limite de tentativas ──────────────────────────────────────────────────────────────────────────────────

_per_ip: dict[str, deque[float]] = {}
_global: deque[float] = deque()


def _prune(window: deque[float], now: float) -> None:
    while window and window[0] <= now - WINDOW_SECONDS:
        window.popleft()


def register_attempt(ip: str) -> int | None:
    """Conta a tentativa. Devolve None se cabe no limite, senão os segundos de espera (Retry-After)."""
    now = _clock()
    for key in list(_per_ip):
        _prune(_per_ip[key], now)
        if not _per_ip[key]:
            del _per_ip[key]
    _prune(_global, now)
    window = _per_ip.setdefault(ip, deque())
    for full, limit in ((window, MAX_ATTEMPTS_PER_IP), (_global, MAX_ATTEMPTS_GLOBAL)):
        if len(full) >= limit:
            return max(1, math.ceil(full[0] + WINDOW_SECONDS - now))
    window.append(now)
    _global.append(now)
    return None


def reset_state() -> None:
    """Zera limites e revogações (testes)."""
    _per_ip.clear()
    _global.clear()
    _revoked.clear()
