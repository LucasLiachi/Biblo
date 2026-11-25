"""Anexos no banco (KB-T05, spec § 3.4; ameaça B5).

O MIME vem do **conteúdo** (assinaturas), nunca da extensão nem do tipo que o cliente declarou. Só pdf, png, jpeg,
gif e webp saem `inline`; todo o resto (inclusive html e svg, que executam script) sai como download isolado.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Mapping
from typing import Any
from urllib.parse import quote

import asyncpg
from fastapi import Response

from app.services.notes_shared import conflict, not_found, unprocessable

MAX_BYTES = 50 * 1024 * 1024  # K1
INLINE_MIMES = frozenset({"application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp"})
_HTML_MARKERS = (
    b"<!doctype html",
    b"<html",
    b"<head",
    b"<body",
    b"<script",
    b"<iframe",
    b"<object",
    b"<embed",
    b"<meta",
    b"<link",
    b"<form",
)
_NAME_CLEAN = re.compile(r"[\x00-\x1f\x7f]")

COLUMNS = (
    "a.id::text AS id, a.library_id::text AS library_id, a.folder_id::text AS folder_id, a.name, a.mime,"
    " a.size_bytes AS size, a.sha256, a.origin, a.created_at"
)


def detect_mime(data: bytes) -> str:
    head = data[:16]
    if data.startswith(b"%PDF-"):
        return "application/pdf"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"PK\x03\x04"):
        return "application/zip"
    if b"\x00" in data[:8192]:
        return "application/octet-stream"
    try:
        text = data[:65536].decode("utf-8-sig") if len(data) <= 65536 else data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return "application/octet-stream"
    probe = text[:4096].lstrip().lower().encode("utf-8")
    if probe.startswith((b"<svg",)) or (probe.startswith((b"<?xml", b"<!--", b"<!doctype svg")) and b"<svg" in probe):
        return "image/svg+xml"
    if any(m in probe for m in _HTML_MARKERS):
        return "text/html"
    return "text/plain"


def clean_name(raw: str | None) -> str:
    """Só o nome do arquivo (sem diretórios), sem controle, no limite do schema; vazio vira `anexo`."""
    name = _NAME_CLEAN.sub("", (raw or "").replace("\\", "/")).split("/")[-1].strip()[:200].strip()
    return "anexo" if name in ("", ".", "..") else name


def attachment_out(row: Mapping[str, Any], used_by: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    out = dict(row)
    out["used_by"] = used_by or []
    return out


async def used_by(conn: asyncpg.Connection, attachment_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
    rows = await conn.fetch(
        "SELECT na.attachment_id::text AS aid, n.id::text AS id, n.library_id::text AS library_id, n.slug, n.title,"
        " n.area, n.subarea, n.status FROM biblo.note_attachments na JOIN biblo.notes n ON n.id = na.note_id"
        " WHERE na.attachment_id = ANY($1::uuid[]) ORDER BY lower(n.title), n.id",
        attachment_ids,
    )
    out: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        out.setdefault(r["aid"], []).append({k: r[k] for k in r.keys() if k != "aid"})
    return out


async def link_note(conn: asyncpg.Connection, note_id: str, attachment_id: str) -> None:
    await conn.execute(
        "INSERT INTO biblo.note_attachments (note_id, attachment_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING",
        note_id,
        attachment_id,
    )


async def store(
    conn: asyncpg.Connection,
    *,
    library_id: str,
    name: str | None,
    data: bytes,
    origin: str,
    note_id: str | None = None,
) -> tuple[dict[str, Any], bool]:
    """Grava (ou reaproveita, por sha256 na biblioteca) um anexo. Devolve (metadados, criado?). Transação do chamador."""
    if not data:
        unprocessable(("file",), "O arquivo está vazio.")
    if len(data) > MAX_BYTES:
        raise ValueError("acima do limite")  # o roteador responde 413 antes de chegar aqui
    if await conn.fetchval("SELECT NOT EXISTS (SELECT 1 FROM biblo.libraries WHERE id = $1::uuid)", library_id):
        not_found("Biblioteca não encontrada.")
    if note_id is not None:
        note_lib = await conn.fetchval("SELECT library_id::text FROM biblo.notes WHERE id = $1::uuid", note_id)
        if note_lib is None:
            not_found("Nota não encontrada.")
        if note_lib != library_id:
            unprocessable(("note_id",), "A nota é de outra biblioteca.")
    sha = hashlib.sha256(data).hexdigest()
    await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", f"att:{library_id}:{sha}")
    existing = await conn.fetchrow(
        f"SELECT {COLUMNS} FROM biblo.attachments a WHERE a.library_id = $1::uuid AND a.sha256 = $2"
        " ORDER BY a.created_at LIMIT 1",
        library_id,
        sha,
    )
    created = existing is None
    if existing is None:
        base = clean_name(name)
        final = base
        taken = await conn.fetchval(
            "SELECT EXISTS (SELECT 1 FROM biblo.attachments WHERE library_id = $1::uuid AND folder_id IS NULL AND name = $2)",
            library_id,
            final,
        )
        if taken:  # mesmo nome, conteúdo diferente: não sobrescreve, acrescenta o início do hash
            stem, dot, ext = base.rpartition(".")
            final = f"{stem}-{sha[:8]}.{ext}" if dot and stem else f"{base}-{sha[:8]}"
        try:
            existing = await conn.fetchrow(
                "WITH ins AS (INSERT INTO biblo.attachments (library_id, name, mime, size_bytes, sha256, content, origin)"
                " VALUES ($1::uuid, $2, $3, $4, $5, $6, $7) RETURNING *)"
                f" SELECT {COLUMNS} FROM ins a",
                library_id,
                final,
                detect_mime(data),
                len(data),
                sha,
                data,
                origin,
            )
        except asyncpg.UniqueViolationError:
            conflict("Já existe um anexo com esse nome nesta biblioteca.")
    assert existing is not None
    if note_id is not None:
        await link_note(conn, note_id, existing["id"])
    return attachment_out(existing, (await used_by(conn, [existing["id"]])).get(existing["id"])), created


def content_response(row: Mapping[str, Any]) -> Response:
    """Conteúdo com os cabeçalhos de B5: inline só na allowlist; o resto é download, `nosniff` e `sandbox`."""
    mime = row["mime"]
    disposition_name = f"filename*=UTF-8''{quote(row['name'], safe='')}"
    headers = {"X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=0, must-revalidate"}
    if mime in INLINE_MIMES:
        headers["Content-Disposition"] = f"inline; {disposition_name}"
        return Response(bytes(row["content"]), media_type=mime, headers=headers)
    headers["Content-Disposition"] = f"attachment; {disposition_name}"
    headers["Content-Security-Policy"] = "sandbox"
    return Response(bytes(row["content"]), media_type="application/octet-stream", headers=headers)
