"""Rotas do servidor MCP sobre transporte HTTP SSE (Server-Sent Events) no FastAPI."""

import asyncio
import json
import logging
import uuid
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Query, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse

from app.mcp.stdio_server import create_configured_dispatcher

log = logging.getLogger("biblo.mcp.sse")
router = APIRouter(prefix="/api/mcp", tags=["MCP"])

# Dispatcher compartilhado da instância da API
_dispatcher = create_configured_dispatcher()

# Filas ativas de sessões SSE: session_id -> asyncio.Queue
_active_sessions: dict[str, asyncio.Queue[str]] = {}


@router.get("/sse")
async def mcp_sse_endpoint(request: Request) -> StreamingResponse:
    """Estabelece canal SSE com o cliente MCP e emite o endpoint para envio de comandos."""
    session_id = str(uuid.uuid4())
    queue: asyncio.Queue[str] = asyncio.Queue()
    _active_sessions[session_id] = queue
    log.info("Nova sessão MCP SSE iniciada: %s", session_id)

    async def event_generator() -> AsyncIterator[str]:
        # 1. Emite o evento inicial obrigatório 'endpoint' do MCP SSE
        post_endpoint = f"/api/mcp/messages?session_id={session_id}"
        yield f"event: endpoint\ndata: {post_endpoint}\n\n"

        # 2. Loop de streaming de mensagens com keep-alive de 20s
        try:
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
    request: Request, session_id: str = Query(...)
) -> Response:
    """Recebe comandos JSON-RPC do cliente e encaminha as respostas via canal SSE da sessão."""
    if session_id not in _active_sessions:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content={"error": f"Sessão MCP '{session_id}' não encontrada ou desconectada."},
        )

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

