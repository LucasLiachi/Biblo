"""Recursos MCP do Biblo: `biblo://notes/{note_id}` devolve o corpo da nota, lido do banco (KB-T06)."""

from pathlib import Path

# Importa app.mcp primeiro para garantir shims de compatibilidade
import app.mcp  # noqa: F401
from app.mcp.protocol import INVALID_PARAMS, McpError
from app.mcp.tools_read import load_note

URI_PREFIX = "biblo://notes/"


def parse_biblo_uri(uri: str) -> str:
    """'biblo://notes/<id>' -> '<id>'."""
    if not uri.startswith(URI_PREFIX) or not uri[len(URI_PREFIX) :].strip("/"):
        raise McpError(INVALID_PARAMS, f"URI inválida (esperado '{URI_PREFIX}{{note_id}}'): {uri}")
    return uri[len(URI_PREFIX) :].strip("/")


async def read_resource_handler(uri: str, libraries_root: Path | None = None) -> str:
    """Lê o corpo (Markdown) da nota apontada pela URI."""
    return str((await load_note(parse_biblo_uri(uri)))["body"])
