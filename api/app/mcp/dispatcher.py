"""Dispatcher central de requisições JSON-RPC 2.0 para o protocolo MCP."""

import inspect
import json
import logging
import time
from collections.abc import Callable
from typing import Any

from app.mcp.protocol import (
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    MCP_PROTOCOL_VERSION,
    METHOD_NOT_FOUND,
    PARSE_ERROR,
    SERVER_NAME,
    SERVER_VERSION,
    McpError,
    format_tool_result,
    make_error,
    make_response,
)

log = logging.getLogger("biblo.mcp")


class McpDispatcher:
    """Gerenciador de ferramentas, recursos e métodos do servidor MCP."""

    def __init__(self) -> None:
        self.tools: dict[str, dict[str, Any]] = {}
        self.tool_handlers: dict[str, Callable[..., Any]] = {}

        self.resources: dict[str, dict[str, Any]] = {}
        self.resource_handlers: dict[str, Callable[..., Any]] = {}

        self.prompts: dict[str, dict[str, Any]] = {}
        self.prompt_handlers: dict[str, Callable[..., Any]] = {}

    def register_tool(
        self,
        name: str,
        description: str,
        input_schema: dict[str, Any],
        handler: Callable[..., Any],
    ) -> None:
        """Registra uma ferramenta MCP."""
        self.tools[name] = {
            "name": name,
            "description": description,
            "inputSchema": input_schema,
        }
        self.tool_handlers[name] = handler

    def register_resource(
        self,
        uri_template: str,
        name: str,
        description: str,
        mime_type: str,
        handler: Callable[..., Any],
    ) -> None:
        """Registra um template de recurso MCP."""
        self.resources[uri_template] = {
            "uriTemplate": uri_template,
            "name": name,
            "description": description,
            "mimeType": mime_type,
        }
        self.resource_handlers[uri_template] = handler

    def register_prompt(
        self,
        name: str,
        description: str,
        arguments: list[dict[str, Any]],
        handler: Callable[..., Any],
    ) -> None:
        """Registra um prompt template MCP."""
        self.prompts[name] = {
            "name": name,
            "description": description,
            "arguments": arguments,
        }
        self.prompt_handlers[name] = handler

    async def dispatch(self, raw_message: str | dict[str, Any]) -> dict[str, Any] | None:
        """Processa uma mensagem JSON-RPC e devolve a resposta (ou None se for notificação)."""
        if isinstance(raw_message, str):
            try:
                msg = json.loads(raw_message)
            except Exception as e:
                return make_error(None, PARSE_ERROR, f"Erro de parsing JSON: {e}")
        else:
            msg = raw_message

        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
            return make_error(
                msg.get("id") if isinstance(msg, dict) else None, INVALID_REQUEST, "Requisição inválida (jsonrpc != 2.0)"
            )

        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if not method or not isinstance(method, str):
            return make_error(req_id, INVALID_REQUEST, "Método não especificado")

        # Notificações (sem ID): não geram resposta no JSON-RPC
        is_notification = req_id is None

        try:
            result = await self._execute_method(method, params)
            if is_notification:
                return None
            return make_response(req_id, result)
        except McpError as e:
            if is_notification:
                log.warning("Erro em notificação MCP %s: %s", method, e)
                return None
            return make_error(req_id, e.code, e.message, e.data)
        except Exception as e:
            log.exception("Erro interno no MCP %s: %s", method, e)
            if is_notification:
                return None
            return make_error(req_id, INTERNAL_ERROR, f"Erro interno do servidor: {e}")

    async def _execute_method(self, method: str, params: dict[str, Any]) -> Any:
        # 1. Handshake e ciclo de vida
        if method == "initialize":
            return {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "serverInfo": {
                    "name": SERVER_NAME,
                    "version": SERVER_VERSION,
                },
                "capabilities": {
                    "tools": {"listChanged": False},
                    "resources": {"subscribe": False, "listChanged": False},
                    "prompts": {"listChanged": False},
                },
            }

        if method == "notifications/initialized":
            return None

        if method == "ping":
            return {}

        # 2. Tools
        if method == "tools/list":
            return {"tools": list(self.tools.values())}

        if method == "tools/call":
            tool_name = params.get("name")
            tool_args = params.get("arguments") or {}
            if not tool_name or tool_name not in self.tool_handlers:
                raise McpError(INVALID_PARAMS, f"Ferramenta desconhecida: '{tool_name}'")

            handler = self.tool_handlers[tool_name]
            started = time.monotonic()
            try:
                output = handler(**tool_args)
                if inspect.isawaitable(output):
                    output = await output
                log.info("ferramenta=%s resultado=ok duracao_ms=%d", tool_name, (time.monotonic() - started) * 1000)
                return format_tool_result(output, is_error=False)
            except Exception as e:
                # Só nome, tipo do erro e duração: argumentos e mensagens podem trazer conteúdo das notas.
                log.warning(
                    "ferramenta=%s resultado=erro tipo=%s duracao_ms=%d",
                    tool_name,
                    type(e).__name__,
                    (time.monotonic() - started) * 1000,
                )
                return format_tool_result(f"Erro ao executar {tool_name}: {e}", is_error=True)

        # 3. Resources
        if method == "resources/list":
            return {"resources": list(self.resources.values())}

        if method == "resources/read":
            uri = params.get("uri")
            if not uri or not isinstance(uri, str):
                raise McpError(INVALID_PARAMS, "URI do recurso é obrigatória")

            # Encontra handler correspondente
            matched_handler = None
            for _tmpl, handler in self.resource_handlers.items():
                if uri.startswith("biblo://"):
                    matched_handler = handler
                    break

            if not matched_handler:
                raise McpError(INVALID_PARAMS, f"Recurso não suportado: '{uri}'")

            try:
                content = matched_handler(uri)
                if inspect.isawaitable(content):
                    content = await content
                return {
                    "contents": [
                        {
                            "uri": uri,
                            "mimeType": "text/markdown",
                            "text": content,
                        }
                    ]
                }
            except Exception as e:
                raise McpError(INTERNAL_ERROR, f"Erro ao ler recurso '{uri}': {e}") from e

        # 4. Prompts
        if method == "prompts/list":
            return {"prompts": list(self.prompts.values())}

        if method == "prompts/get":
            prompt_name = params.get("name")
            prompt_args = params.get("arguments") or {}
            if not prompt_name or prompt_name not in self.prompt_handlers:
                raise McpError(INVALID_PARAMS, f"Prompt desconhecido: '{prompt_name}'")

            handler = self.prompt_handlers[prompt_name]
            messages = handler(**prompt_args)
            if inspect.isawaitable(messages):
                messages = await messages
            return {"messages": messages}

        raise McpError(METHOD_NOT_FOUND, f"Método MCP não encontrado: '{method}'")
