import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app import db
from app.config import settings
from app.db.migrator import MigrationError
from app.middlewares.security import SecurityMiddleware
from app.routers.attachments import router as attachments_router
from app.routers.chat import router as chat_router
from app.routers.clients import router as clients_router
from app.routers.deliveries import router as deliveries_router
from app.routers.export import router as export_router
from app.routers.files import router as files_router
from app.routers.folders import router as folders_router
from app.routers.index_routes import router as index_router
from app.routers.libraries import router as libraries_router
from app.routers.links_graph import router as links_graph_router
from app.routers.mcp_routes import router as mcp_router
from app.routers.notes import router as notes_router
from app.routers.search import router as search_router
from app.routers.search import v1_router as search_v1_router
from app.routers.settings import router as settings_router
from app.routers.taxonomy import router as taxonomy_router
from app.services import auth, auth_session, bootstrap_service, llm_settings
from app.services.indexer import Indexer, set_indexer

log = logging.getLogger("biblo")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    settings.LIBRARIES_ROOT.mkdir(parents=True, exist_ok=True)
    llm_settings.apply(llm_settings.load())
    connection_pool = None
    try:
        connection_pool = await db.connect()
        async with connection_pool.acquire() as conn:
            if await db.ensure_schema(conn):
                log.warning("Schema do índice (re)criado; as bibliotecas serão reindexadas do disco.")
        try:  # depois das migrações e com o pool aberto; falhar aqui não derruba a API (Vegapunk e Athena só ficam sem token)
            await bootstrap_service.ensure_service_clients(
                connection_pool, settings.BIBLO_SERVICE_TOKEN_DIR, settings.BIBLO_ATHENA_TOKEN_DIR
            )
        except Exception as exc:
            log.error("Provisionamento dos tokens de serviço (Vegapunk e Athena) falhou (%s).", type(exc).__name__)
    except MigrationError:  # banco existe mas a migração falhou: subir assim serviria dados num schema errado
        await db.close()
        raise
    except Exception as exc:  # só indisponibilidade de conexão é tolerada
        log.error("Banco indisponível (%s). Edição funciona; busca e chat ficam desativados.", exc)
        await db.close()  # pool que chegou a abrir não pode ficar vazando
        connection_pool = None
    indexer = Indexer(connection_pool)
    set_indexer(indexer)
    await indexer.start()
    yield
    await indexer.stop()
    set_indexer(None)
    await auth.drain_background()  # carimbos de last_used_at pendentes
    await db.close()


app = FastAPI(
    title="Biblo Knowledge Studio API",
    description="Bibliotecas local-first (Markdown + Excalidraw), índice híbrido e chat RAG (Pergunte para o Biblo).",
    version="0.2.0",
    docs_url="/api/docs" if settings.is_dev else None,
    redoc_url=None,
    openapi_url="/api/openapi.json" if settings.is_dev else None,
    lifespan=lifespan,
)

app.add_middleware(SecurityMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["Content-Type", "If-Match", "X-Biblo-Token", "Idempotency-Key", "Authorization"],
    expose_headers=["ETag"],
)
# Anti-DNS-rebinding: só aceita Host conhecido (a porta é ignorada pelo middleware).
app.add_middleware(TrustedHostMiddleware, allowed_hosts=settings.ALLOWED_HOSTS)


@app.get("/api/health", tags=["Saúde"])
async def health_check() -> dict[str, object]:
    return {"status": "ok", "db_connected": db.pool() is not None, "libraries_mounted": settings.LIBRARIES_ROOT.exists()}


class SessionLogin(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=1, max_length=1024)


def _cross_site(request: Request) -> bool:
    origin = request.headers.get("origin")
    if origin is not None and origin not in settings.ALLOWED_ORIGINS:
        return True
    return request.headers.get("sec-fetch-site") == "cross-site"


@app.get("/api/session", tags=["Sessão"])
async def session_status(request: Request) -> dict[str, bool]:
    """Diz se a requisição já tem sessão humana. Nunca emite cookie nem devolve o token (decisão de 2026-11-04)."""
    return {"authenticated": auth_session.is_human_request(request)}


@app.post("/api/session", tags=["Sessão"], status_code=204)
async def login(body: SessionLogin, request: Request) -> Response:
    """Login do humano: confere o SESSION_TOKEN colado na tela e grava o cookie de sessão assinada.

    Limite de tentativas por IP antes de comparar, para o 429 não revelar se o token confere.
    """
    if _cross_site(request):  # o SecurityMiddleware já barra; repetido aqui porque esta rota emite a sessão
        return Response(status_code=403)
    retry_after = auth_session.register_attempt(request.client.host if request.client else "desconhecido")
    if retry_after is not None:
        return JSONResponse(
            status_code=429,
            content={"detail": "Muitas tentativas. Aguarde e tente de novo."},
            headers={"Retry-After": str(retry_after)},
        )
    if not auth_session.token_matches(body.token):
        log.warning("Login recusado (token inválido).")
        return JSONResponse(status_code=401, content={"detail": "Token de sessão inválido."})
    response = Response(status_code=204)
    response.set_cookie(
        auth_session.COOKIE_NAME,
        auth_session.issue(),
        max_age=auth_session.SESSION_TTL_SECONDS,
        httponly=True,
        samesite="strict",
        path=auth_session.COOKIE_PATH,
        secure=False,
    )
    return response


@app.delete("/api/session", tags=["Sessão"], status_code=204)
async def logout(request: Request) -> Response:
    """Apaga o cookie e revoga a sessão que ele carregava."""
    auth_session.revoke(request.cookies.get(auth_session.COOKIE_NAME))
    response = Response(status_code=204)
    response.delete_cookie(auth_session.COOKIE_NAME, path=auth_session.COOKIE_PATH, httponly=True, samesite="strict")
    return response


app.include_router(files_router)
app.include_router(search_router)
app.include_router(search_v1_router)
app.include_router(chat_router)
app.include_router(settings_router)
app.include_router(index_router)
app.include_router(mcp_router)
app.include_router(clients_router)
app.include_router(notes_router)
app.include_router(folders_router)
app.include_router(libraries_router)
app.include_router(links_graph_router)
app.include_router(taxonomy_router)
app.include_router(attachments_router)
app.include_router(deliveries_router)
app.include_router(export_router)
