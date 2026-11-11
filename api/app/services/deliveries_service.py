"""Entregas de produtores (KB-T05, spec § 3.4; ameaças B2, B4, B6).

O produtor (Vegapunk) só cria nota ou revisão, sempre pela API: nada é sobrescrito, tudo cai no histórico (revisão
tipo `entrega`, autor `vegapunk`) e desfazer é restaurar a revisão anterior. Repetir o `Idempotency-Key` devolve a
mesma entrega. Conflito de base (`base_revision` velha) é 409 com a revisão atual, e nada é gravado.
"""

from __future__ import annotations

import json
import re
from typing import Any

import asyncpg

from app.services import attachments_service as attachment_svc
from app.services import auth
from app.services.notes_shared import (
    FieldErrors,
    conflict,
    fetch_library,
    lock_for_write,
    not_found,
    path_segment_error,
    sha256_text,
)
from app.services.revisions import add_revision

AUTHOR = "vegapunk"
IDEMPOTENCY_KEY = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_FM_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]{0,63}$")
FM_MAX_DEPTH, FM_MAX_KEYS, FM_MAX_LIST, FM_MAX_STR = 3, 50, 100, 2000
_SOURCE_URL = re.compile(r"^https?://\S+$", re.IGNORECASE)


# ── Validação (B4) ──────────────────────────────────────────────────────────────────────────────────────────


def _fm_value(errors: FieldErrors, path: tuple[str | int, ...], value: Any, depth: int, budget: list[int]) -> None:
    if value is None or isinstance(value, bool | int | float):
        return
    if isinstance(value, str):
        if len(value) > FM_MAX_STR:
            errors.add(("frontmatter", *path), f"Texto longo demais (máximo {FM_MAX_STR} caracteres).")
    elif isinstance(value, list):
        if len(value) > FM_MAX_LIST:
            errors.add(("frontmatter", *path), f"Lista longa demais (máximo {FM_MAX_LIST} itens).")
            return
        for i, item in enumerate(value):
            _fm_value(errors, (*path, i), item, depth + 1, budget)
    elif isinstance(value, dict):
        if depth >= FM_MAX_DEPTH:
            errors.add(("frontmatter", *path), f"Aninhamento acima de {FM_MAX_DEPTH} níveis.")
            return
        for k, v in value.items():
            budget[0] += 1
            if budget[0] > FM_MAX_KEYS:
                errors.add(("frontmatter", *path), f"Chaves demais (máximo {FM_MAX_KEYS}).")
                return
            if not isinstance(k, str) or not _FM_KEY.match(k):
                errors.add(("frontmatter", *path, str(k)[:40]), "Nome de campo inválido (letras, dígitos, _ e -).")
                continue
            _fm_value(errors, (*path, k), v, depth + 1, budget)
    else:
        errors.add(("frontmatter", *path), "Tipo de valor não permitido.")


def check_frontmatter(errors: FieldErrors, frontmatter: Any) -> None:
    """Schema do frontmatter vindo da web: objeto de campos simples, sem estrutura arbitrária (B4)."""
    if not isinstance(frontmatter, dict):
        errors.add(("frontmatter",), "O frontmatter precisa ser um objeto.")
        return
    _fm_value(errors, (), frontmatter, 0, [0])
    if "tipo" in frontmatter and not isinstance(frontmatter["tipo"], str):
        errors.add(("frontmatter", "tipo"), "O campo 'tipo' precisa ser texto.")


async def _check_taxonomy(conn: asyncpg.Connection, errors: FieldErrors, area: str | None, subarea: str | None) -> None:
    # TODO(KB-T04): trocar por `taxonomy.validate(...)` quando a validação unificada do KB-T04 estiver no `main`.
    if area is None:
        errors.add(("area",), "A área é obrigatória.", "missing")
    elif not await conn.fetchval("SELECT EXISTS (SELECT 1 FROM biblo.taxonomy_areas WHERE code = $1)", area):
        errors.add(("area",), f"Área '{area}' não existe na taxonomia.")
        return
    if subarea is None:
        errors.add(("subarea",), "A subárea é obrigatória.", "missing")
    elif area is not None and not await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM biblo.taxonomy_subareas WHERE area_code = $1 AND code = $2)", area, subarea
    ):
        errors.add(("subarea",), f"Subárea '{subarea}' não pertence à área '{area}'.")


async def _check_folder(conn: asyncpg.Connection, errors: FieldErrors, library_id: str, folder_id: str | None) -> None:
    if folder_id is None:
        return
    owner = await conn.fetchval("SELECT library_id::text FROM biblo.folders WHERE id = $1::uuid", folder_id)
    if owner is None:
        errors.add(("folder_id",), "Pasta não encontrada.")
    elif owner != library_id:
        errors.add(("folder_id",), "A pasta é de outra biblioteca.")


async def _check_attachments(conn: asyncpg.Connection, errors: FieldErrors, library_id: str, ids: list[str]) -> None:
    if not ids:
        return
    found = {
        r["id"]
        for r in await conn.fetch(
            "SELECT id::text AS id FROM biblo.attachments WHERE library_id = $1::uuid AND id = ANY($2::uuid[])", library_id, ids
        )
    }
    for i, aid in enumerate(ids):
        if aid not in found:
            errors.add(("attachment_ids", i), "Anexo não encontrado nesta biblioteca.")


# ── Leitura ─────────────────────────────────────────────────────────────────────────────────────────────────

_SELECT = """
SELECT d.id::text AS id, c.name AS client, d.idempotency_key, d.kind AS type, d.library_id::text AS library_id,
       d.folder_id::text AS folder_id, coalesce(f.path, '') AS folder_path, d.area, d.subarea,
       d.note_id::text AS note_id, d.revision_id::text AS revision_id, r.number AS revision_number,
       (SELECT p.id::text FROM biblo.note_revisions p WHERE p.note_id = d.note_id AND p.number = d.base_revision)
           AS previous_revision_id,
       d.source_url, d.source_title, d.source_type, d.created_at
FROM biblo.deliveries d
JOIN biblo.api_clients c ON c.id = d.client_id
JOIN biblo.note_revisions r ON r.id = d.revision_id
LEFT JOIN biblo.folders f ON f.id = d.folder_id
"""


def delivery_out(row: Any) -> dict[str, Any]:
    return {
        "id": row["id"],
        "client": row["client"],
        "idempotency_key": row["idempotency_key"],
        "type": row["type"],
        "destination": {
            "library_id": row["library_id"],
            "folder_id": row["folder_id"],
            "folder_path": row["folder_path"],
            "area": row["area"],
            "subarea": row["subarea"],
        },
        "note_id": row["note_id"],
        "revision_id": row["revision_id"],
        "revision_number": row["revision_number"],
        "previous_revision_id": row["previous_revision_id"],
        "source": {"url": row["source_url"], "title": row["source_title"], "kind": row["source_type"]},
        "created_at": row["created_at"],
    }


async def list_deliveries(
    conn: asyncpg.Connection, *, library_id: str | None, client: str | None, limit: int
) -> list[dict[str, Any]]:
    where: list[str] = ["true"]
    args: list[Any] = []
    if library_id:
        args.append(library_id)
        where.append(f"d.library_id = ${len(args)}::uuid")
    if client:
        args.append(client)
        where.append(f"c.name = ${len(args)}")
    args.append(limit)
    rows = await conn.fetch(f"{_SELECT} WHERE {' AND '.join(where)} ORDER BY d.created_at DESC, d.id LIMIT ${len(args)}", *args)
    return [delivery_out(r) for r in rows]


async def _fetch(conn: asyncpg.Connection, delivery_id: str) -> dict[str, Any]:
    return delivery_out(await conn.fetchrow(f"{_SELECT} WHERE d.id = $1::uuid", delivery_id))


# ── Escrita ─────────────────────────────────────────────────────────────────────────────────────────────────


async def deliver(
    conn: asyncpg.Connection, *, client_id: Any, client_name: str, key: str, data: dict[str, Any]
) -> tuple[dict[str, Any], bool]:
    """Executa a entrega numa transação do chamador. Devolve (entrega, criada?); `False` = repetição da mesma chave."""
    # Serializa chaves iguais: a segunda espera e então encontra a entrega da primeira.
    await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", f"delivery:{client_id}:{key}")
    prior = await conn.fetchval(
        "SELECT id::text FROM biblo.deliveries WHERE client_id = $1 AND idempotency_key = $2", client_id, key
    )
    if prior is not None:
        return await _fetch(conn, prior), False

    if data["type"] == "criar":
        note_id, revision_id, base = await _create(conn, data)
    else:
        note_id, revision_id, base = await _revise(conn, data)
    note = await conn.fetchrow("SELECT library_id, folder_id, area, subarea FROM biblo.notes WHERE id = $1::uuid", note_id)
    assert note is not None
    source = data.get("source") or {}
    delivery_id = await conn.fetchval(
        "INSERT INTO biblo.deliveries (client_id, idempotency_key, kind, library_id, folder_id, area, subarea, note_id,"
        " revision_id, base_revision, source_url, source_title, source_type)"
        " VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid, $9::uuid, $10, $11, $12, $13) RETURNING id::text",
        client_id,
        key,
        data["type"],
        note["library_id"],
        note["folder_id"],
        note["area"],
        note["subarea"],
        note_id,
        revision_id,
        base,
        source.get("url"),
        source.get("title"),
        source.get("kind"),
    )
    await auth.audit(
        conn,
        actor=auth.client_actor(client_name),
        client_id=client_id,
        action="entrega",
        target_type="note",
        target_id=note_id,
        details={"tipo": data["type"], "idempotency_key": key},
    )
    return await _fetch(conn, delivery_id), True


def _required(errors: FieldErrors, data: dict[str, Any], *names: str) -> None:
    for n in names:
        if data.get(n) is None:
            errors.add((n,), f"O campo '{n}' é obrigatório.", "missing")


def _check_source(errors: FieldErrors, data: dict[str, Any]) -> None:
    url = (data.get("source") or {}).get("url")
    if url is not None and (len(url) > 2048 or not _SOURCE_URL.match(url)):
        errors.add(("source", "url"), "A URL da fonte precisa ser http ou https.")


async def _create(conn: asyncpg.Connection, data: dict[str, Any]) -> tuple[str, str, int | None]:
    errors = FieldErrors()
    _required(errors, data, "library_id", "slug", "title")
    for stray in ("note_id", "base_revision"):
        if data.get(stray) is not None:
            errors.add((stray,), f"'{stray}' só vale em entrega do tipo 'revisar'.")
    if data.get("slug") and (msg := path_segment_error(data["slug"], "O slug")):
        errors.add(("slug",), msg)
    if data.get("title") is not None and not data["title"].strip():
        errors.add(("title",), "O título é obrigatório.", "missing")
    frontmatter = data.get("frontmatter") or {}
    check_frontmatter(errors, frontmatter)
    _check_source(errors, data)
    await _check_taxonomy(conn, errors, data.get("area"), data.get("subarea"))
    library_id, folder_id = data.get("library_id"), data.get("folder_id")
    if library_id is not None:
        await fetch_library(conn, library_id)
        await _check_folder(conn, errors, library_id, folder_id)
        await _check_attachments(conn, errors, library_id, data.get("attachment_ids") or [])
    errors.raise_if_any()

    taken = await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM biblo.notes WHERE library_id = $1::uuid AND folder_id IS NOT DISTINCT FROM $2::uuid"
        " AND slug = $3)",
        library_id,
        folder_id,
        data["slug"],
    )
    if taken:
        conflict(f"Já existe uma nota '{data['slug']}' nesta pasta.")
    body = data.get("body") or ""
    note_id = await conn.fetchval(
        "INSERT INTO biblo.notes (library_id, folder_id, slug, title, area, subarea, frontmatter, body, content_hash,"
        " created_by, updated_by) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $10)"
        " RETURNING id::text",
        library_id,
        folder_id,
        data["slug"],
        data["title"],
        data["area"],
        data["subarea"],
        json.dumps(frontmatter),
        body,
        sha256_text(body),
        AUTHOR,
    )
    number = await add_revision(conn, note_id, kind="entrega", author=AUTHOR, message=_message(data))
    for aid in data.get("attachment_ids") or []:
        await attachment_svc.link_note(conn, note_id, aid)
    return note_id, await _revision_id(conn, note_id, number), None


async def _revise(conn: asyncpg.Connection, data: dict[str, Any]) -> tuple[str, str, int | None]:
    errors = FieldErrors()
    _required(errors, data, "note_id", "base_revision")
    if data.get("slug") is not None:
        errors.add(("slug",), "Revisar não renomeia a nota.")
    if all(data.get(k) is None for k in ("body", "title", "frontmatter")):
        errors.add(("body",), "Envie ao menos um entre body, title e frontmatter.")
    if data.get("title") is not None and not data["title"].strip():
        errors.add(("title",), "O título é obrigatório.", "missing")
    if data.get("frontmatter") is not None:
        check_frontmatter(errors, data["frontmatter"])
    _check_source(errors, data)
    if data.get("area") is not None or data.get("subarea") is not None:
        await _check_taxonomy(conn, errors, data.get("area"), data.get("subarea"))
    errors.raise_if_any()

    note_id, base = data["note_id"], data["base_revision"]
    # 404, 409 (base velha ou nota arquivada, com a revisão atual) e trava da nota, nesta ordem.
    note = await lock_for_write(conn, note_id, f'"{base}"')
    errors = FieldErrors()
    await _check_attachments(conn, errors, note["library_id"], data.get("attachment_ids") or [])
    errors.raise_if_any()

    fields: dict[str, Any] = {k: data[k] for k in ("title", "body", "area", "subarea") if data.get(k) is not None}
    if data.get("frontmatter") is not None:
        fields["frontmatter"] = json.dumps(data["frontmatter"])
    sets, args = [], [note_id]
    for k, v in fields.items():
        args.append(v)
        sets.append(f"{k} = ${len(args)}{'::jsonb' if k == 'frontmatter' else ''}")
    if sets:
        await conn.execute(f"UPDATE biblo.notes SET {', '.join(sets)} WHERE id = $1::uuid", *args)
    number = await add_revision(conn, note_id, kind="entrega", author=AUTHOR, message=_message(data))
    for aid in data.get("attachment_ids") or []:
        await attachment_svc.link_note(conn, note_id, aid)
    return note_id, await _revision_id(conn, note_id, number), base


def _message(data: dict[str, Any]) -> str | None:
    title = (data.get("source") or {}).get("title")
    return f"Entrega: {title}"[:200] if title else None


async def _revision_id(conn: asyncpg.Connection, note_id: str, number: int) -> str:
    rid = await conn.fetchval(
        "SELECT id::text FROM biblo.note_revisions WHERE note_id = $1::uuid AND number = $2", note_id, number
    )
    if rid is None:  # pragma: no cover - acabamos de gravar
        not_found("Revisão não encontrada.")
    return str(rid)
