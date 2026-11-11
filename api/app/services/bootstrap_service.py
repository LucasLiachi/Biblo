"""Provisionamento do token de serviço do Vegapunk (KB-T09, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO, B10/B11).

No boot da API, depois das migrações e com o pool aberto, garante o cliente ``vegapunk`` e o arquivo
``<BIBLO_SERVICE_TOKEN_DIR>/vegapunk.token`` (uma linha: o token em claro; modo 0600). No banco fica só o hash.

Contrato com o consumidor (Vegapunk):
- arquivo: ``vegapunk.token``; conteúdo = ``bbl_<12 hex>_<segredo>`` + ``\\n``; releia a cada chamada;
- uso: ``Authorization: Bearer <token>`` na API v1 (``http://biblo_api:8000``);
- escopos: ``ler`` e ``publicar`` (ver ``VEGAPUNK_SCOPES``).

Rotação (B11): só quando o arquivo falta, não bate com o hash do cliente ou o cliente não existe.
Cliente `vegapunk` revogado a mão com o arquivo presente: respeitado (``revogado``), sem reprovisionar.
Boot seguinte com o arquivo batendo não muda nada. Um advisory lock serializa boots concorrentes.
"""

from __future__ import annotations

import asyncio
import logging
import os
import stat
from pathlib import Path

import asyncpg

from app.services import auth
from app.services.bootstrap_token import write_secret_atomic

log = logging.getLogger("biblo.bootstrap")

CLIENT_NAME = "vegapunk"
TOKEN_FILENAME = "vegapunk.token"
# AK-T02: o Athena só lê a base (proxy somente leitura). Nunca `publicar` nem `escrever`.
ATHENA_CLIENT_NAME = "athena"
ATHENA_TOKEN_FILENAME = "athena.token"
ATHENA_SCOPES = ["ler"]
# "revisar" é um tipo de entrega (kind), não um escopo: o CHECK de biblo.api_clients só admite ler/publicar/escrever e
# `publicar` cobre entregas de criar e revisar (§ 3.2). Nunca `escrever`: o Vegapunk não edita nem apaga notas direto.
VEGAPUNK_SCOPES = ["ler", "publicar"]
_LOCK_KEY = 0x42494231  # "BIB1"


def _read_token(path: Path) -> str | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return None  # ausente, link simbólico (ELOOP) ou ilegível: trata como ausente e regrava
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        with os.fdopen(os.dup(fd), "r", encoding="utf-8") as fh:
            return fh.read().strip() or None
    except (OSError, UnicodeDecodeError):
        return None
    finally:
        os.close(fd)


def _file_matches(token: str | None, row: asyncpg.Record | None) -> bool:
    if token is None or row is None or not row["active"]:
        return False
    if auth.parse_prefix(token) != row["token_prefix"]:
        return False
    return auth.verify_token(row["token_hash"], token)


async def ensure_vegapunk_client(pool: asyncpg.Pool, token_dir: Path) -> str:
    return await ensure_service_client(pool, token_dir, CLIENT_NAME, TOKEN_FILENAME, VEGAPUNK_SCOPES)


async def ensure_service_clients(pool: asyncpg.Pool, token_dir: Path, athena_token_dir: Path | None = None) -> dict[str, str]:
    """Provisiona ``vegapunk`` (em ``token_dir``) e ``athena`` (em ``athena_token_dir``, diretório só dele: o Athena o monta
    ``:ro`` e vê a rotação por ``os.replace`` sem reinício). Falha de um não impede o outro."""
    out: dict[str, str] = {}
    for name, filename, scopes, directory in (
        (CLIENT_NAME, TOKEN_FILENAME, VEGAPUNK_SCOPES, token_dir),
        (ATHENA_CLIENT_NAME, ATHENA_TOKEN_FILENAME, ATHENA_SCOPES, athena_token_dir or token_dir),
    ):
        try:
            out[name] = await ensure_service_client(pool, directory, name, filename, scopes)
        except Exception as exc:
            log.error("Provisionamento do token de %s falhou (%s).", name, type(exc).__name__)
            out[name] = "falhou"
    return out


async def ensure_service_client(pool: asyncpg.Pool, token_dir: Path, client_name: str, filename: str, scopes: list[str]) -> str:
    """Devolve ``sem_diretorio`` | ``revogado`` | ``inalterado`` | ``provisionado`` | ``rotacionado``. Nunca loga o token."""
    token_dir = Path(token_dir)
    if not token_dir.is_dir():
        log.warning(
            "Diretório do token de serviço (%s) não existe: cliente %s sem token. O Biblo segue funcionando; "
            "crie o diretório no host e reinicie a API.",
            token_dir,
            client_name,
        )
        return "sem_diretorio"
    target = token_dir / filename
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT pg_advisory_xact_lock($1)", _LOCK_KEY)
        row = await conn.fetchrow(
            "SELECT id, token_prefix, token_hash, scopes, active FROM biblo.api_clients WHERE name = $1", client_name
        )
        if row is not None and not row["active"] and await asyncio.to_thread(os.path.lexists, target):
            # Revogado a mão (as rotações automáticas renomeiam o antigo): respeita. Só reprovisiona se o humano
            # remover o arquivo do token ou o cliente deixar de existir.
            await auth.audit(
                conn,
                actor="sistema",
                action="cliente.revogado_respeitado",
                client_id=row["id"],
                target_type="api_client",
                target_id=str(row["id"]),
                details={"nome": client_name, "token_prefix": row["token_prefix"]},
            )
            log.warning(
                "O cliente %s está revogado e o arquivo do token (%s) existe: nada foi reprovisionado. "
                "Apague o arquivo e reinicie a API para gerar um token novo.",
                client_name,
                target,
            )
            return "revogado"
        current = await asyncio.to_thread(_read_token, target)
        if await asyncio.to_thread(_file_matches, current, row):
            assert row is not None
            if sorted(row["scopes"]) == sorted(scopes):
                return "inalterado"
            await conn.execute("UPDATE biblo.api_clients SET scopes = $2 WHERE id = $1", row["id"], scopes)
            await auth.audit(
                conn,
                actor="sistema",
                action="cliente.escopos_corrigidos",
                client_id=row["id"],
                target_type="api_client",
                target_id=str(row["id"]),
                details={"nome": client_name, "escopos": scopes},
            )
            return "inalterado"
        issued = await asyncio.to_thread(auth.generate_token)
        rotated = row is not None
        if row is not None:
            # O nome é UNIQUE: o cliente antigo é revogado e renomeado (nunca apagado: auditoria aponta para ele).
            await conn.execute(
                "UPDATE biblo.api_clients SET active = false, revoked_at = COALESCE(revoked_at, now()), name = $2 WHERE id = $1",
                row["id"],
                f"{client_name}-revogado-{row['token_prefix']}",
            )
            if row["active"]:
                await auth.audit(
                    conn,
                    actor="sistema",
                    action="cliente.revogado",
                    client_id=row["id"],
                    target_type="api_client",
                    target_id=str(row["id"]),
                    details={"nome": client_name, "token_prefix": row["token_prefix"], "motivo": "rotacao"},
                )
        new = await conn.fetchrow(
            "INSERT INTO biblo.api_clients (name, token_prefix, token_hash, scopes) VALUES ($1, $2, $3, $4) RETURNING id",
            client_name,
            issued.prefix,
            issued.hash,
            scopes,
        )
        assert new is not None
        await auth.audit(
            conn,
            actor="sistema",
            action="cliente.provisionado",
            client_id=new["id"],
            target_type="api_client",
            target_id=str(new["id"]),
            details={"nome": client_name, "escopos": scopes, "token_prefix": issued.prefix, "rotacao": rotated},
        )
        # Última operação antes do commit (o audit já foi): se a gravação falhar, a transação desfaz e nada muda no banco.
        await asyncio.to_thread(write_secret_atomic, target, issued.token, replace=True)
    log.warning("Token de serviço do %s %s em %s (modo 0600).", client_name, "rotacionado" if rotated else "provisionado", target)
    return "rotacionado" if rotated else "provisionado"
