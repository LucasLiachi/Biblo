"""GET /api/v1/taxonomy: áreas com subáreas (KB-T04). Leitura: sessão humana ou token com escopo de leitura."""

from typing import Any

import asyncpg
from fastapi import APIRouter, Depends

from app.services.notes_deps import get_pool, require_read

router = APIRouter(prefix="/api/v1", tags=["Taxonomia"])


@router.get("/taxonomy", dependencies=[Depends(require_read)])
async def taxonomy(pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        areas = await conn.fetch("SELECT code, name, folder FROM biblo.taxonomy_areas ORDER BY position, code")
        subs = await conn.fetch("SELECT area_code, code, name, folder FROM biblo.taxonomy_subareas ORDER BY position, code")
    by_area: dict[str, list[dict[str, str]]] = {a["code"]: [] for a in areas}
    for s in subs:
        by_area[s["area_code"]].append({"code": s["code"], "name": s["name"], "folder": s["folder"]})
    return {
        "areas": [{"code": a["code"], "name": a["name"], "folder": a["folder"], "subareas": by_area[a["code"]]} for a in areas]
    }
