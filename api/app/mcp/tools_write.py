"""Ferramentas MCP de escrita: desligadas (KB-T06).

O conhecimento mora no banco e toda escrita precisa de If-Match, validação do CONTRATO e autoria. Gravar pelo MCP
exigiria um autor próprio (hoje a API de notas grava como `humano`) e o escopo `escrever` do token de serviço, então
as três ferramentas continuam listadas, mas respondem com a orientação abaixo. Agentes publicam pelo fluxo de entrega
(`POST /api/v1/deliveries`) e o humano edita pela API de notas. Religar = voltar a chamar `notes_service` aqui.
"""

from pathlib import Path
from typing import Any

# Importa app.mcp primeiro para garantir inicialização de shims
import app.mcp  # noqa: F401
from app.mcp.protocol import McpError

DISABLED_MESSAGE = (
    "Escrita via MCP desligada: o conhecimento mora no banco. Publique pelo fluxo de entrega "
    "(POST /api/v1/deliveries, com token de serviço) ou edite pela API de notas (PATCH /api/v1/notes/{id} com If-Match)."
)
METHOD_NOT_ALLOWED = -32000


async def _disabled(**_: Any) -> dict[str, Any]:
    raise McpError(METHOD_NOT_ALLOWED, DISABLED_MESSAGE)


async def tool_write_note(*_: Any, **__: Any) -> dict[str, Any]:
    return await _disabled()


async def tool_append_note(*_: Any, **__: Any) -> dict[str, Any]:
    return await _disabled()


async def tool_create_atomic_note(*_: Any, **__: Any) -> dict[str, Any]:
    return await _disabled()


def register_write_tools(dispatcher: Any, libraries_root: Path | None = None) -> None:
    """Registra as ferramentas de escrita, todas desligadas (a resposta é `isError` com a orientação)."""
    for name, summary in (
        ("biblo_write_note", "Criar ou atualizar uma nota."),
        ("biblo_append_note", "Adicionar conteúdo ao fim de uma nota ou de uma seção."),
        ("biblo_create_atomic_note", "Criar uma nota atômica."),
    ):
        dispatcher.register_tool(
            name=name,
            description=f"[DESLIGADA] {summary} {DISABLED_MESSAGE}",
            input_schema={"type": "object", "properties": {}, "additionalProperties": True},
            handler=_disabled,
        )
