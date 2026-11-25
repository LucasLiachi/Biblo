"""Rotas do servidor MCP sobre transporte HTTP SSE (Server-Sent Events) no FastAPI.

Acesso (spec `FEAT_BIBLO_MCP_FERRAMENTAS_DE_LEITURA` [H1]): as duas rotas exigem `require_read` (sessão humana,
`X-Biblo-Token` ou token de serviço com `ler`/`escrever`). A sessão SSE guarda quem a abriu, e `messages` só aceita o
mesmo principal: conhecer o `session_id` não basta para mandar comandos numa sessão alheia.
"""

import asyncio
import json
import logging
import uuid
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse

from app.mcp.stdio_server import create_configured_dispatcher
from app.middlewares.access import Principal, require_read

log = logging.getLogger("biblo.mcp.sse")
router = APIRouter(prefix="/api/mcp", tags=["MCP"])

# Dispatcher compartilhado da instância da API
_dispatcher = create_configured_dispatcher()

# Filas ativas de sessões SSE: session_id -> asyncio.Queue
_active_sessions: dict[str, asyncio.Queue[str]] = {}
# Dono de cada sessão SSE: session_id -> identidade do principal que a abriu
_session_owners: dict[str, str] = {}


def owner_key(principal: Principal) -> str:
    """Identidade estável do principal: o humano, ou o cliente de serviço pelo id."""
    return principal.actor if principal.client_id is None else f"servico:{principal.client_id}"


@router.get("/sse")
async def mcp_sse_endpoint(request: Request, principal: Principal = Depends(require_read)) -> StreamingResponse:
    """Estabelece canal SSE com o cliente MCP e emite o endpoint para envio de comandos."""
    session_id = str(uuid.uuid4())
    queue: asyncio.Queue[str] = asyncio.Queue()
    owner = owner_key(principal)

    async def event_generator() -> AsyncIterator[str]:
        # Registra só quando o stream começa, e o `try` cobre o primeiro evento: cliente que cai antes ou logo depois
        # não deixa a sessão na memória. O cliente só conhece o id pelo primeiro evento, então nada chega antes.
        _active_sessions[session_id] = queue
        _session_owners[session_id] = owner
        log.info("Nova sessão MCP SSE iniciada: %s", session_id)
        try:
            # 1. Emite o evento inicial obrigatório 'endpoint' do MCP SSE
            post_endpoint = f"/api/mcp/messages?session_id={session_id}"
            yield f"event: endpoint\ndata: {post_endpoint}\n\n"

            # 2. Loop de streaming de mensagens com keep-alive de 20s
            while True:
                if await request.is_disconnected():
                    log.info("Cliente desconectado da sessão MCP: %s", session_id)
                    break
                try:
                    payload = await asyncio.wait_for(queue.get(), timeout=20.0)
                    yield f"event: message\ndata: {payload}\n\n"
                except TimeoutError:
                    # Keep-alive SSE para evitar timeout de proxies (ex: Nginx/Traefik)
                    yield ": ping\n\n"
        finally:
            _active_sessions.pop(session_id, None)
            _session_owners.pop(session_id, None)
            log.info("Sessão MCP encerrada: %s", session_id)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/messages", status_code=status.HTTP_202_ACCEPTED)
async def mcp_messages_endpoint(
    request: Request, session_id: str = Query(...), principal: Principal = Depends(require_read)
) -> Response:
    """Recebe comandos JSON-RPC do cliente e encaminha as respostas via canal SSE da sessão."""
    if session_id not in _active_sessions:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content={"error": f"Sessão MCP '{session_id}' não encontrada ou desconectada."},
        )
    if _session_owners.get(session_id) != owner_key(principal):
        return JSONResponse(status_code=status.HTTP_403_FORBIDDEN, content={"error": "A sessão MCP é de outro cliente."})

    try:
        body: dict[str, Any] = await request.json()
    except Exception as e:
        log.warning("Payload JSON inválido em /api/mcp/messages: %s", e)
        return JSONResponse(
            status_code=status.HTTP_400_BAD_REQUEST,
            content={"error": "Payload JSON-RPC inválido."},
        )

    # Executa o dispatch da mensagem
    response = await _dispatcher.dispatch(body)

    # Notificações não geram resposta no JSON-RPC
    if response is not None:
        serialized = json.dumps(response, ensure_ascii=False)
        queue = _active_sessions.get(session_id)
        if queue is not None:
            await queue.put(serialized)

    return Response(content="Accepted", status_code=status.HTTP_202_ACCEPTED)
