"""Sessão humana do Biblo (spec FEAT_BIBLO_SEM_LOGIN_NO_NAVEGADOR).

Não há login nem cookie. É humano:
- todo pedido cujo par TCP (``request.client.host``) é o ``biblo_web`` (``WEB_PROXY_IP``, IP fixo na ``biblo_net``).
  O uvicorn roda com ``--no-proxy-headers`` (o padrão dele liga proxy_headers) e o nginx limpa ``X-Forwarded-For``:
  o IP visto é o do par real e
  ``X-Forwarded-For`` forjado é ignorado;
- ou quem manda o cabeçalho ``X-Biblo-Token`` com o ``SESSION_TOKEN`` (scripts do humano na 6111). Token do ``.env``
  pode ser curto (mínimo 4, risco aceito em lab local 127.0.0.1): o cabeçalho errado conta no limite por IP.

Limite por IP (sem teto global): 5 tentativas por 60 s.
"""

from __future__ import annotations

import hmac
import math
import time
from collections import deque

from fastapi import Request

from app.config import settings

# Só por IP (sem teto global: ver docstring do módulo). Token do .env pode ser curto (>= 4): vale para o X-Biblo-Token errado.
MAX_ATTEMPTS_PER_IP = 5
WINDOW_SECONDS = 60.0


def _clock() -> float:
    return time.time()


def token_matches(candidate: str | None) -> bool:
    """Compara com o SESSION_TOKEN em tempo constante (bytes, para aceitar qualquer caractere)."""
    if not candidate or not settings.SESSION_TOKEN:
        return False
    return hmac.compare_digest(candidate.encode("utf-8"), settings.SESSION_TOKEN.encode("utf-8"))


def is_human_request(request: Request) -> bool:
    """Ponto único de "esta requisição é do humano?": par TCP = biblo_web (WEB_PROXY_IP) ou X-Biblo-Token."""
    if request.client is not None and request.client.host == settings.WEB_PROXY_IP:
        return True
    candidate = request.headers.get("x-biblo-token")
    if candidate is None:
        return False
    ip = request.client.host if request.client else "desconhecido"
    if is_blocked(ip):  # antes de comparar: nem o token certo passa até a janela vencer 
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
    """Zera os limites (testes)."""
    _per_ip.clear()
