import asyncpg
from fastapi import APIRouter, Depends, Query

from app.services.notes_deps import get_pool, require_read
from app.services.notes_search import search_notes

# Busca das notas do banco (KB-T06): sessão humana ou token de serviço com escopo de leitura.
v1_router = APIRouter(prefix="/api/v1", tags=["Busca"], dependencies=[Depends(require_read)])


@v1_router.get("/search")
async def search_v1(
    q: str = Query(..., min_length=1, max_length=500),
    library: str | None = Query(None, max_length=100),
    area: str | None = Query(None, max_length=10),
    subarea: str | None = Query(None, max_length=10),
    limit: int = Query(10, ge=1, le=50),
    db_pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, object]:
    async with db_pool.acquire() as conn:
        items = await search_notes(conn, q, library=library, area=area, subarea=subarea, limit=limit)
    return {"mode": "text", "items": items, "total": len(items)}
