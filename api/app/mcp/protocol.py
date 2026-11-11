"""Definições e tipos do protocolo MCP (Model Context Protocol) sobre JSON-RPC 2.0."""

import json
from typing import Any

MCP_PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "biblo"
SERVER_VERSION = "0.2.0"

# Códigos de erro padrão JSON-RPC 2.0
PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603


class McpError(Exception):
    """Erro de execução do protocolo MCP com código JSON-RPC."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data

    def to_dict(self) -> dict[str, Any]:
        err: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.data is not None:
            err["data"] = self.data
        return err


def make_response(req_id: Any, result: Any) -> dict[str, Any]:
    """Cria resposta de sucesso JSON-RPC 2.0."""
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "result": result,
    }


def make_error(req_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    """Cria resposta de erro JSON-RPC 2.0."""
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": err,
    }


def format_tool_result(content: Any, is_error: bool = False) -> dict[str, Any]:
    """Formata o resultado de uma tool no padrão do MCP (content array de textos)."""
    text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False, default=str)
    return {
        "content": [{"type": "text", "text": text}],
        "isError": is_error,
    }
