"""Bibliotecas, pastas virtuais e árvore de destino (KB-T03, spec § 3.1–§ 3.2).

Integridade de pastas fica aqui (achado da revisão do KB-T01): `path` = caminho da mãe + "/" + nome, sem ciclos,
mãe na mesma biblioteca. Mudanças de estrutura de uma biblioteca são serializadas por um advisory lock da transação,
para dois movimentos concorrentes não fecharem um ciclo.
"""

from __future__ import annotations

import re
from typing import Any

import asyncpg

from app.services.notes_shared import (
    FieldErrors,
    conflict,
    fetch_library,
    library_out,
    not_found,
    path_segment_error,
    unprocessable,
)

_LIBRARY_SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
FOLDER_COLUMNS = "id::text AS id, library_id::text AS library_id, parent_id::text AS parent_id, name, path"


def _folder_out(row: asyncpg.Record) -> dict[str, Any]:
    return {k: row[k] for k in ("id", "library_id", "parent_id", "name", "path")}


async def _lock_structure(conn: asyncpg.Connection, library_id: str) -> None:
    await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended('biblo.folders:' || $1::text, 0))", library_id)


# ── Bibliotecas ─────────────────────────────────────────────────────────────────────────────────────────────


async def list_libraries(conn: asyncpg.Connection) -> list[dict[str, Any]]:
    rows = await conn.fetch(
        "SELECT id::text AS id, slug, name, description, contract_validation FROM biblo.libraries ORDER BY lower(name), slug"
    )
    return [library_out(r) for r in rows]


async def get_library(conn: asyncpg.Connection, library_id: str) -> dict[str, Any]:
    return library_out(await fetch_library(conn, library_id))


async def create_library(conn: asyncpg.Connection, data: dict[str, Any]) -> dict[str, Any]:
    errors = FieldErrors()
    if not _LIBRARY_SLUG.match(data["slug"]):
        errors.add(("slug",), "Slug da biblioteca: letras minúsculas, números e hífen (ex.: second-brain).")
    if not data["name"].strip():
        errors.add(("name",), "O nome é obrigatório.", "missing")
    errors.raise_if_any()
    try:
        library_id = await conn.fetchval(
            "INSERT INTO biblo.libraries (slug, name, description, contract_validation) VALUES ($1, $2, $3, $4)"
            " RETURNING id::text",
            data["slug"],
            data["name"].strip(),
            data.get("description") or "",
            bool(data.get("validate_contract", False)),
        )
    except asyncpg.UniqueViolationError:
        conflict("Já existe uma biblioteca com esse slug.")
    return await get_library(conn, library_id)


async def library_tree(conn: asyncpg.Connection, library_id: str) -> dict[str, Any]:
    """Pastas aninhadas (por nome) e notas ativas (por título) de uma biblioteca."""
    library = await get_library(conn, library_id)
    folders = await conn.fetch(f"SELECT {FOLDER_COLUMNS} FROM biblo.folders WHERE library_id = $1::uuid", library_id)
    notes = await conn.fetch(
        "SELECT id::text AS id, library_id::text AS library_id, folder_id::text AS folder_id, slug, title, area, subarea, status"
        " FROM biblo.notes WHERE library_id = $1::uuid AND status = 'ativa' ORDER BY lower(title), slug, id",
        library_id,
    )
    notes_by_folder: dict[str | None, list[dict[str, Any]]] = {}
    for n in notes:
        ref = {k: n[k] for k in ("id", "library_id", "slug", "title", "area", "subarea", "status")}
        notes_by_folder.setdefault(n["folder_id"], []).append(ref)
    children: dict[str | None, list[asyncpg.Record]] = {}
    for f in sorted(folders, key=lambda f: (f["name"].lower(), f["name"])):
        children.setdefault(f["parent_id"], []).append(f)

    def build(parent: str | None) -> list[dict[str, Any]]:
        return [
            {**_folder_out(f), "folders": build(f["id"]), "notes": notes_by_folder.get(f["id"], [])}
            for f in children.get(parent, [])
        ]

    return {"library": library, "folders": build(None), "notes": notes_by_folder.get(None, [])}


# ── Pastas ──────────────────────────────────────────────────────────────────────────────────────────────────


async def list_folders(conn: asyncpg.Connection, library_id: str) -> list[dict[str, Any]]:
    await fetch_library(conn, library_id)
    rows = await conn.fetch(f"SELECT {FOLDER_COLUMNS} FROM biblo.folders WHERE library_id = $1::uuid ORDER BY path", library_id)
    return [_folder_out(r) for r in rows]


async def _fetch_folder(conn: asyncpg.Connection, folder_id: str, *, for_update: bool = False) -> asyncpg.Record:
    row = await conn.fetchrow(
        f"SELECT {FOLDER_COLUMNS} FROM biblo.folders WHERE id = $1::uuid{' FOR UPDATE' if for_update else ''}", folder_id
    )
    if row is None:
        not_found("Pasta não encontrada.")
    return row


async def _parent_path(conn: asyncpg.Connection, library_id: str, parent_id: str | None) -> str | None:
    if parent_id is None:
        return None
    parent = await conn.fetchrow("SELECT library_id::text AS library_id, path FROM biblo.folders WHERE id = $1::uuid", parent_id)
    if parent is None or parent["library_id"] != library_id:
        unprocessable(("parent_id",), "A pasta-mãe não existe nesta biblioteca.")
    return str(parent["path"])


async def _check_name_free(conn: asyncpg.Connection, library_id: str, path: str, self_id: str | None = None) -> None:
    if await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM biblo.folders WHERE library_id = $1::uuid AND path = $2 AND id IS DISTINCT FROM $3::uuid)",
        library_id,
        path,
        self_id,
    ):
        conflict("Já existe uma pasta com esse nome.")


async def create_folder(conn: asyncpg.Connection, data: dict[str, Any]) -> dict[str, Any]:
    library_id, parent_id, name = data["library_id"], data.get("parent_id"), data["name"]
    await fetch_library(conn, library_id)
    if msg := path_segment_error(name, "O nome"):
        unprocessable(("name",), msg)
    await _lock_structure(conn, library_id)
    parent_path = await _parent_path(conn, library_id, parent_id)
    path = f"{parent_path}/{name}" if parent_path is not None else name
    await _check_name_free(conn, library_id, path)
    folder_id = await conn.fetchval(
        "INSERT INTO biblo.folders (library_id, parent_id, name, path) VALUES ($1::uuid, $2::uuid, $3, $4) RETURNING id::text",
        library_id,
        parent_id,
        name,
        path,
    )
    return _folder_out(await _fetch_folder(conn, folder_id))


async def update_folder(conn: asyncpg.Connection, folder_id: str, data: dict[str, Any]) -> dict[str, Any]:
    """Renomear (`name`) e mover (`parent_id`) são o mesmo PATCH; as descendentes herdam o novo prefixo do `path`."""
    current = await _fetch_folder(conn, folder_id)
    library_id = current["library_id"]
    await _lock_structure(conn, library_id)
    current = await _fetch_folder(conn, folder_id, for_update=True)
    name = data["name"] if "name" in data else current["name"]
    parent_id = data["parent_id"] if "parent_id" in data else current["parent_id"]
    if msg := path_segment_error(name, "O nome"):
        unprocessable(("name",), msg)
    old_path = current["path"]
    parent_path = await _parent_path(conn, library_id, parent_id)
    if parent_path is not None and (parent_path == old_path or parent_path.startswith(old_path + "/")):
        unprocessable(("parent_id",), "Uma pasta não pode ir para dentro de si mesma nem de uma descendente.")
    new_path = f"{parent_path}/{name}" if parent_path is not None else name
    if new_path != old_path:
        await _check_name_free(conn, library_id, new_path, folder_id)
    await conn.execute(
        "UPDATE biblo.folders SET name = $2, parent_id = $3::uuid, path = $4 WHERE id = $1::uuid",
        folder_id,
        name,
        parent_id,
        new_path,
    )
    if new_path != old_path:
        await conn.execute(
            "UPDATE biblo.folders SET path = $3 || substr(path, length($2) + 1)"
            " WHERE library_id = $1::uuid AND left(path, length($2) + 1) = $2 || '/'",
            library_id,
            old_path,
            new_path,
        )
    return _folder_out(await _fetch_folder(conn, folder_id))


async def delete_folder(conn: asyncpg.Connection, folder_id: str, recursive: bool = False) -> None:
    """Só pasta vazia: sem subpastas, notas (mesmo arquivadas), anexos nem entregas.

    Com `recursive`, apaga também as subpastas, desde que nenhuma pasta da árvore guarde nota, anexo ou entrega. A
    checagem e a exclusão são uma transação só: ou a árvore inteira sai, ou nada muda (D4).
    """
    current = await _fetch_folder(conn, folder_id)
    await _lock_structure(conn, current["library_id"])
    current = await _fetch_folder(conn, folder_id, for_update=True)
    if not recursive:
        busy = await conn.fetchval(
            "SELECT EXISTS (SELECT 1 FROM biblo.folders WHERE parent_id = $1::uuid)"
            " OR EXISTS (SELECT 1 FROM biblo.notes WHERE folder_id = $1::uuid)"
            " OR EXISTS (SELECT 1 FROM biblo.attachments WHERE folder_id = $1::uuid)"
            " OR EXISTS (SELECT 1 FROM biblo.deliveries WHERE folder_id = $1::uuid)",
            folder_id,
        )
        if busy:
            conflict("A pasta não está vazia.")
        await conn.execute("DELETE FROM biblo.folders WHERE id = $1::uuid", folder_id)
        return
    tree = await conn.fetch(
        "SELECT id::text AS id FROM biblo.folders WHERE library_id = $1::uuid"
        " AND (id = $2::uuid OR left(path, length($3) + 1) = $3 || '/')"
        " ORDER BY length(path) DESC FOR UPDATE",
        current["library_id"],
        folder_id,
        current["path"],
    )
    ids = [r["id"] for r in tree]
    counts = await conn.fetchrow(
        "SELECT (SELECT count(*) FROM biblo.notes WHERE folder_id = ANY($1::uuid[])) AS notes,"
        " (SELECT count(*) FROM biblo.attachments WHERE folder_id = ANY($1::uuid[])) AS attachments,"
        " (SELECT count(*) FROM biblo.deliveries WHERE folder_id = ANY($1::uuid[])) AS deliveries",
        ids,
    )
    assert counts is not None
    held = [
        f"{n} {one if n == 1 else many}"
        for n, one, many in (
            (counts["notes"], "nota (mesmo arquivada)", "notas (mesmo arquivadas)"),
            (counts["attachments"], "anexo", "anexos"),
            (counts["deliveries"], "entrega", "entregas"),
        )
        if n
    ]
    if held:
        conflict(f"A pasta tem {', '.join(held)}. Mova ou apague o conteúdo antes; nada foi alterado.")
    for fid in ids:  # da mais funda para a raiz: a FK do pai é RESTRICT
        await conn.execute("DELETE FROM biblo.folders WHERE id = $1::uuid", fid)
