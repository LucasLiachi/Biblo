"""Sessão humana do Biblo (decisão do humano 2026-11-04, opção 1; spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO, fim do documento).

Antes, ``GET /api/session`` entregava o cookie a qualquer programa da máquina ou container da ``ailab_net``. Agora:
- o humano cola o ``SESSION_TOKEN`` (do ``.env``) uma vez; ``POST /api/session`` confere em tempo constante;
- o cookie ``biblo_session`` leva uma **sessão assinada**, não o token: ``v1.<expira>.<nonce>.<hmac>``, com
  HMAC-SHA256 cuja chave deriva do ``SESSION_TOKEN`` (trocar o token derruba todas as sessões);
- tentativas são limitadas por IP. O uvicorn só aceita ``X-Forwarded-For`` vindo do ``biblo_web`` (``--proxy-headers`` com
  ``FORWARDED_ALLOW_IPS=172.31.61.10``, ver ``docker-compose.yml``), então o IP não é escolhido pelo cliente. Não há teto
  global: com o IP confiável, ele deixaria qualquer container da ``ailab_net`` bloquear o login do humano.
  Limitação residual aceita (lab local): o limite por IP ainda permite travar o humano por até 60 s a quem divide o
  IP dele: (a) qualquer programa do host que use a 6110 chega pelo gateway da ``biblo_net``, o mesmo IP do navegador;
  (b) qualquer container da ``ailab_net`` que chame ``ailab_labframe:6122`` divide o IP do labframe com quem usa o
  Biblo dentro do Athena;
- ``DELETE /api/session`` apaga o cookie e revoga o nonce em memória (vale até o fim do processo; depois de reiniciar,
  um cookie copiado continua válido até expirar: limitação aceita para um lab local).

O cabeçalho ``X-Biblo-Token`` com o próprio token continua aceito para scripts do humano (ver ``is_human_request``).
Token do ``.env`` curto (mínimo 4, decisão do humano em 2026-11-05, risco aceito em lab local 127.0.0.1): por isso o cabeçalho
errado também conta no limite por IP. Limitação: a chave do HMAC da sessão é um SHA-256 simples do token, então um cookie
vazado permite adivinhar um token curto offline; use token longo se isso importar.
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

# Só por IP (sem teto global: ver docstring do módulo). O token do .env pode ser curto (>= 4, escolha do humano):
# por isso o limite vale também para o cabeçalho X-Biblo-Token errado, não só para o POST /api/session.
MAX_ATTEMPTS_PER_IP = 5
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
    if is_valid(request.cookies.get(COOKIE_NAME)):
        return True
    candidate = request.headers.get("x-biblo-token")
    if candidate is None:
        return False
    ip = request.client.host if request.client else "desconhecido"
    if is_blocked(ip):  # antes de comparar: nem o token certo passa até a janela vencer (mesmo critério do login)
        return False
    if token_matches(candidate):
        return True
    register_attempt(ip)  # token errado no cabeçalho conta como tentativa: sem isso um token curto cairia por força bruta
    return False


# ── Limite de tentativas ──────────────────────────────────────────────────────────────────────────────────

_per_ip: dict[str, deque[float]] = {}


def _prune(window: deque[float], now: float) -> None:
    while window and window[0] <= now - WINDOW_SECONDS:
        window.popleft()


def is_blocked(ip: str) -> bool:
    """True se o IP já esgotou as tentativas da janela (não conta tentativa)."""
    window = _per_ip.get(ip)
    if window is None:
        return False
    _prune(window, _clock())
    return len(window) >= MAX_ATTEMPTS_PER_IP


def register_attempt(ip: str) -> int | None:
    """Conta a tentativa. Devolve None se cabe no limite, senão os segundos de espera (Retry-After)."""
    now = _clock()
    for key in list(_per_ip):
        _prune(_per_ip[key], now)
        if not _per_ip[key]:
            del _per_ip[key]
    window = _per_ip.setdefault(ip, deque())
    if len(window) >= MAX_ATTEMPTS_PER_IP:
        return max(1, math.ceil(window[0] + WINDOW_SECONDS - now))
    window.append(now)
    return None


def reset_state() -> None:
    """Zera limites e revogações (testes)."""
    _per_ip.clear()
    _revoked.clear()
