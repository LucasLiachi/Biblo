"""Tokens de serviço e auditoria (KB-T02, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.1, § 3.2, § 9 B3).

Formato do token: ``bbl_<12 hex>_<segredo>``. ``bbl_<12 hex>`` é o prefixo público (coluna ``token_prefix``, usado para
achar o cliente); o segredo tem 32 bytes aleatórios em base64url. No banco fica só o hash argon2id do token inteiro.
O valor em claro sai uma única vez, na resposta de criação, e nunca é gravado nem logado.

Tempo constante: o prefixo localiza o cliente, mas a decisão vem sempre de uma verificação argon2 (inclusive contra
um hash fictício quando o prefixo não existe), então o tempo da resposta não revela quais prefixos existem.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import secrets
import time
import uuid
from collections import deque
from dataclasses import dataclass
from typing import Any

import asyncpg
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

log = logging.getLogger("biblo.auth")

SCOPES = ("ler", "publicar", "escrever")
TOKEN_PREFIX = "bbl"
_PREFIX_RE = re.compile(rf"^({TOKEN_PREFIX}_[0-9a-f]{{12}})_([A-Za-z0-9_-]+)$")

# Parâmetros mínimos da OWASP para argon2id (19 MiB, t=2). O segredo tem 256 bits de entropia: o custo existe para
# o hash vazado não virar token, não para resistir a dicionário; mantê-lo baixo evita ~50 ms por requisição.
_hasher = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1)
DUMMY_HASH = _hasher.hash(secrets.token_urlsafe(32))

LAST_USED_GRACE_SECONDS = 30

# Negações de token de serviço (401) por IP numa janela deslizante: acima disso, 429 sem nem verificar o token.
MAX_DENIALS_PER_IP = 30
DENIAL_WINDOW_SECONDS = 60.0
# Auditoria de token desconhecido: no máximo uma linha por IP nesta janela (o resto só conta, não grava).
UNKNOWN_AUDIT_WINDOW_SECONDS = 60.0


@dataclass(frozen=True)
class IssuedToken:
    token: str  # em claro: só para a resposta de criação
    prefix: str
    hash: str


def generate_token() -> IssuedToken:
    prefix = f"{TOKEN_PREFIX}_{secrets.token_hex(6)}"
    token = f"{prefix}_{secrets.token_urlsafe(32)}"
    return IssuedToken(token=token, prefix=prefix, hash=_hasher.hash(token))


def parse_prefix(token: str) -> str | None:
    """Prefixo público de um token bem formado; None para qualquer outra coisa."""
    match = _PREFIX_RE.match(token)
    return match[1] if match else None


def verify_token(stored_hash: str, token: str) -> bool:
    try:
        return _hasher.verify(stored_hash, token)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def check_candidate(stored_hash: str | None, token: str) -> bool:
    """Compara sempre via argon2: sem hash conhecido, usa o fictício e devolve False."""
    ok = verify_token(stored_hash if stored_hash is not None else DUMMY_HASH, token)
    return ok and stored_hash is not None


@dataclass(frozen=True)
class ServiceClient:
    id: uuid.UUID
    name: str
    scopes: tuple[str, ...]


@dataclass(frozen=True)
class AuthOutcome:
    client: ServiceClient | None  # cliente identificado pelo prefixo (mesmo quando negado)
    reason: str | None  # None = autenticado; senão: token_desconhecido · segredo_invalido · token_revogado


async def authenticate(conn: asyncpg.Connection, token: str) -> AuthOutcome:
    prefix = parse_prefix(token)
    row = None
    if prefix is not None:
        row = await conn.fetchrow(
            "SELECT id, name, scopes, active, token_hash FROM biblo.api_clients WHERE token_prefix = $1", prefix
        )
    # argon2 é CPU: fora do event loop para não travar as outras requisições.
    ok = await asyncio.to_thread(check_candidate, row["token_hash"] if row else None, token)
    if row is None:
        return AuthOutcome(None, "token_desconhecido")
    client = ServiceClient(row["id"], row["name"], tuple(row["scopes"]))
    if not ok:
        return AuthOutcome(client, "segredo_invalido")
    if not row["active"]:
        return AuthOutcome(client, "token_revogado")
    return AuthOutcome(client, None)


# ── Último uso, sem bloquear a requisição ─────────────────────────────────────────────────────────────────

_background: set[asyncio.Task[None]] = set()


async def _touch_last_used(pool: asyncpg.Pool, client_id: uuid.UUID) -> None:
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE biblo.api_clients SET last_used_at = now() WHERE id = $1 AND active"
            " AND (last_used_at IS NULL OR last_used_at < now() - make_interval(secs => $2))",
            client_id,
            LAST_USED_GRACE_SECONDS,
        )


async def _guarded(coro: Any) -> None:
    try:
        await coro
    except Exception as exc:  # o uso já foi autorizado; falhar aqui só perde o carimbo
        log.warning("Não foi possível atualizar last_used_at: %s", type(exc).__name__)


def schedule_last_used(pool: asyncpg.Pool, client_id: uuid.UUID) -> None:
    task = asyncio.get_running_loop().create_task(_guarded(_touch_last_used(pool, client_id)))
    _background.add(task)
    task.add_done_callback(_background.discard)


async def drain_background() -> None:
    """Espera as atualizações pendentes (testes e desligamento)."""
    while _background:
        await asyncio.gather(*list(_background), return_exceptions=True)


# ── Limite de negações por IP ─────────────────────────────────────────────────────────────────────────────

_denials: dict[str, deque[float]] = {}
_unknown_audited: dict[str, float] = {}


def _clock() -> float:
    return time.monotonic()


def _window(ip: str, now: float) -> deque[float]:
    for key in list(_denials):
        w = _denials[key]
        while w and w[0] <= now - DENIAL_WINDOW_SECONDS:
            w.popleft()
        if not w:
            del _denials[key]
    return _denials.setdefault(ip, deque())


def denial_retry_after(ip: str) -> int | None:
    """Segundos de espera se o IP estourou o limite de negações; None se ainda pode tentar."""
    now = _clock()
    w = _window(ip, now)
    if len(w) >= MAX_DENIALS_PER_IP:
        return max(1, math.ceil(w[0] + DENIAL_WINDOW_SECONDS - now))
    return None


def register_denial(ip: str) -> None:
    _window(ip, _clock()).append(_clock())


def _should_audit_unknown(ip: str) -> bool:
    now = _clock()
    for key in [k for k, t in _unknown_audited.items() if t <= now - UNKNOWN_AUDIT_WINDOW_SECONDS]:
        del _unknown_audited[key]
    if ip in _unknown_audited:
        return False
    _unknown_audited[ip] = now
    return True


def reset_limits() -> None:
    """Zera limites e agregação (testes)."""
    _denials.clear()
    _unknown_audited.clear()


# ── Auditoria (biblo.audit_log é só acréscimo) ────────────────────────────────────────────────────────────


async def audit(
    conn: asyncpg.Connection,
    *,
    actor: str,
    action: str,
    client_id: uuid.UUID | None = None,
    target_type: str | None = None,
    target_id: str | None = None,
    details: dict[str, Any] | None = None,
) -> None:
    """Registra um evento. Nunca passe token, segredo ou hash em ``details``."""
    await conn.execute(
        "INSERT INTO biblo.audit_log (actor, client_id, action, target_type, target_id, details)"
        " VALUES ($1, $2, $3, $4, $5, $6::jsonb)",
        actor,
        client_id,
        action,
        target_type,
        target_id,
        json.dumps(details or {}, ensure_ascii=False),
    )


def client_actor(name: str) -> str:
    return f"cliente:{name}"


async def audit_denied(
    pool: asyncpg.Pool,
    *,
    client: ServiceClient | None,
    reason: str,
    method: str,
    path: str,
    ip: str,
    required: list[str] | None = None,
) -> None:
    """Registra um uso negado sem deixar a falha da auditoria virar 500 (a resposta continua 401/403).

    Token desconhecido (sem cliente) grava no máximo uma linha por IP por minuto: ruído não enche o audit_log.
    """
    if client is None and not _should_audit_unknown(ip):
        return
    details: dict[str, Any] = {"motivo": reason, "metodo": method, "rota": path, "ip": ip}
    if required is not None:
        details["exigido"] = required
    try:
        async with pool.acquire() as conn:
            await audit(
                conn,
                actor=client_actor(client.name) if client else "anonimo",
                action="acesso.negado",
                client_id=client.id if client else None,
                target_type="api_client" if client else None,
                target_id=str(client.id) if client else None,
                details=details,
            )
    except Exception as exc:
        log.error("Falha ao auditar acesso negado: %s", type(exc).__name__)
