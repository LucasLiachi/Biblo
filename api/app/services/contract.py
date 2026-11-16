"""Validação do CONTRATO da nota na escrita (KB-T04, `Vegapunk/CONTRATO.md` § 6).

Vale só para bibliotecas com `contract_validation` (K3, a `second-brain`). Erros no formato 422 do FastAPI.
"""

from __future__ import annotations

import re
from typing import Any

import asyncpg

from app.services.notes_shared import FieldErrors

# AAAA-MM-DD_AREA_SUB_TIPO_nome-do-conceito_vNN (o importador usa a mesma forma).
SLUG_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})_([A-Z]{2,5})_([A-Z]{2,5})_(CORE|SUPPORT|TEMP)_(.+)_v(\d{2,})$")
REQUIRED_FRONTMATTER = ("id_criacao", "tipo", "fontes", "tags")
NOTE_TYPES = ("literatura", "permanente", "moc", "rascunho")
SLUG_HINT = "AAAA-MM-DD_AREA_SUB_TIPO_nome-do-conceito_vNN"


def check_slug(errors: FieldErrors, slug: str, area: str | None, subarea: str | None) -> None:
    m = SLUG_RE.match(slug)
    if m is None:
        errors.add(("slug",), f"O slug fora do padrão do CONTRATO: use {SLUG_HINT}.")
        return
    if (area is not None and m[4] != area) or (subarea is not None and m[5] != subarea):
        errors.add(("slug",), "A área e a subárea do slug não coincidem com as da nota.")


def check_frontmatter(errors: FieldErrors, frontmatter: dict[str, Any]) -> None:
    for key in REQUIRED_FRONTMATTER:
        if key not in frontmatter:
            errors.add(("frontmatter", key), f"O campo '{key}' é obrigatório no frontmatter do CONTRATO.", "missing")
    tipo = frontmatter.get("tipo")
    if tipo is not None and tipo not in NOTE_TYPES:
        errors.add(("frontmatter", "tipo"), f"O tipo deve ser um destes: {', '.join(NOTE_TYPES)}.")
    for key in ("fontes", "tags"):
        if key in frontmatter and not isinstance(frontmatter[key], list):
            errors.add(("frontmatter", key), f"O campo '{key}' deve ser uma lista.")


def validate_new(errors: FieldErrors, data: dict[str, Any]) -> None:
    """Criação: área e subárea obrigatórias, slug no padrão e frontmatter completo."""
    if not data.get("area"):
        errors.add(("area",), "A área é obrigatória nesta biblioteca (CONTRATO).", "missing")
    if not data.get("subarea"):
        errors.add(("subarea",), "A subárea é obrigatória nesta biblioteca (CONTRATO).", "missing")
    check_slug(errors, data["slug"], data.get("area"), data.get("subarea"))
    check_frontmatter(errors, data.get("frontmatter") or {})


async def check_taxonomy(conn: asyncpg.Connection, errors: FieldErrors, area: str | None, subarea: str | None) -> None:
    """Destino de entrega: área e subárea obrigatórias e existentes na taxonomia (subárea dentro da área)."""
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
