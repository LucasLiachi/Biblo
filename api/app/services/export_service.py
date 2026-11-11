"""Exportação em Markdown (KB-T07b): zip em streaming no formato de pastas do Vegapunk/CONTRATO.md § 3.

`knowledge/<AREA>/<SUBAREA>/<slug>.md` (frontmatter + corpo atual) e `recursos/…` (anexos). Notas arquivadas vão para
`_arquivadas/` (o importador não lê essa pasta: arquivada não volta como ativa por engano). Sem `library`, todas as
bibliotecas saem, cada uma sob `<slug-da-biblioteca>/`. O zip é montado entrada a entrada: a memória é a de um anexo.
"""

from __future__ import annotations

import json
import re
import zipfile
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Any

import asyncpg

_PLAIN = re.compile(r"^[^\s\[\{\"'#\-][^\n\r]*$")  # texto que o importador devolve igual, sem aspas
_KEY = re.compile(r"^[A-Za-z_][\w-]*$")
_CHUNK_ROWS = 50


class _Sink:
    """Destino não-seekable do ZipFile: acumula bytes até o gerador drenar."""

    def __init__(self) -> None:
        self.buf = bytearray()

    def write(self, data: bytes) -> int:
        self.buf += data
        return len(data)

    def flush(self) -> None:
        return None

    def drain(self) -> bytes:
        out = bytes(self.buf)
        self.buf.clear()
        return out


def _value(v: Any) -> str:
    if isinstance(v, str) and v.strip() == v and _PLAIN.match(v):
        return v
    return json.dumps(v, ensure_ascii=False)


def render_note(frontmatter: dict[str, Any], body: str) -> str:
    lines = [f"{k}: {_value(v)}" for k, v in frontmatter.items() if _KEY.match(str(k))]
    if not lines:
        return body
    return "---\n" + "\n".join(lines) + "\n---\n" + body


def _safe(path: str) -> str:
    parts = [p for p in path.split("/") if p not in ("", ".", "..")]
    return "/".join(parts)


def _info(name: str, when: datetime | None) -> zipfile.ZipInfo:
    stamp = (when or datetime(1980, 1, 1)).timetuple()[:6]
    info = zipfile.ZipInfo(name, date_time=stamp if stamp[0] >= 1980 else (1980, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o644 << 16
    return info


def _load_fm(raw: Any) -> dict[str, Any]:
    data = json.loads(raw) if isinstance(raw, str) else raw
    return dict(data or {})


async def library_exists(conn: asyncpg.Connection, slug: str) -> bool:
    return bool(await conn.fetchval("SELECT EXISTS (SELECT 1 FROM biblo.libraries WHERE slug = $1)", slug))


async def stream_zip(pool: asyncpg.Pool, library: str | None) -> AsyncIterator[bytes]:
    sink = _Sink()
    async with pool.acquire() as conn, conn.transaction(isolation="repeatable_read", readonly=True):
        libs = await conn.fetch(
            "SELECT id::text AS id, slug FROM biblo.libraries WHERE ($1::text IS NULL OR slug = $1) ORDER BY slug", library
        )
        with zipfile.ZipFile(sink, "w") as zf:  # type: ignore[call-overload]
            for lib in libs:
                prefix = "" if library else f"{lib['slug']}/"
                async for row in conn.cursor(
                    "SELECT n.slug, n.frontmatter::text AS fm, n.body, n.status, n.updated_at,"
                    " coalesce(f.path, 'knowledge') AS folder"
                    " FROM biblo.notes n LEFT JOIN biblo.folders f ON f.id = n.folder_id"
                    " WHERE n.library_id = $1::uuid ORDER BY f.path NULLS FIRST, n.slug",
                    lib["id"],
                    prefetch=_CHUNK_ROWS,
                ):
                    folder = _safe(row["folder"])
                    if row["status"] == "arquivada":
                        folder = "_arquivadas/" + (folder.removeprefix("knowledge/") if folder != "knowledge" else "")
                    path = _safe(f"{prefix}{folder}/{row['slug']}.md")
                    text = render_note(_load_fm(row["fm"]), row["body"])
                    zf.writestr(_info(path, row["updated_at"]), text.encode("utf-8"))
                    yield sink.drain()
                atts = await conn.fetch(
                    "SELECT a.id::text AS id, a.name, a.created_at, coalesce(f.path, 'recursos') AS folder"
                    " FROM biblo.attachments a LEFT JOIN biblo.folders f ON f.id = a.folder_id"
                    " WHERE a.library_id = $1::uuid ORDER BY f.path NULLS FIRST, a.name",
                    lib["id"],
                )
                for att in atts:
                    content = await conn.fetchval("SELECT content FROM biblo.attachments WHERE id = $1::uuid", att["id"])
                    path = _safe(f"{prefix}{att['folder']}/{att['name']}")
                    zf.writestr(_info(path, att["created_at"]), bytes(content))
                    del content
                    yield sink.drain()
        yield sink.drain()
