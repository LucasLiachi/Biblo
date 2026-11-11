"""Servidor de transporte Stdio para o protocolo MCP no Biblo."""

import asyncio
import json
import logging
import sys
from pathlib import Path

# Garante inicialização de shims
import app.mcp  # noqa: F401
from app.mcp.dispatcher import McpDispatcher
from app.mcp.resources import read_resource_handler
from app.mcp.tools_read import register_read_tools
from app.mcp.tools_write import register_write_tools

# Logs estritamente para stderr para proteger stdout (canal de dados JSON-RPC)
logging.basicConfig(
    stream=sys.stderr,
    level=logging.INFO,
    format="[Biblo-MCP] %(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("biblo.mcp.stdio")


def create_configured_dispatcher(libraries_root: Path | None = None) -> McpDispatcher:
    """Cria e configura o McpDispatcher com todas as tools e resources do Biblo."""
    dispatcher = McpDispatcher()

    # Registra ferramentas de leitura e busca
    register_read_tools(dispatcher, libraries_root=libraries_root)

    # Registra as ferramentas de escrita (desligadas, com mensagem clara)
    register_write_tools(dispatcher, libraries_root=libraries_root)

    # Registra recurso de leitura biblo://notes/{note_id}
    dispatcher.register_resource(
        uri_template="biblo://notes/{note_id}",
        name="Nota Biblo",
        description="Leitura do corpo (Markdown) de uma nota do banco, pelo id.",
        mime_type="text/markdown",
        handler=lambda uri: read_resource_handler(uri, libraries_root=libraries_root),
    )

    return dispatcher


async def run_stdio_server(libraries_root: Path | None = None) -> None:
    """Executa o loop principal lendo de sys.stdin e respondendo em sys.stdout."""
    dispatcher = create_configured_dispatcher(libraries_root=libraries_root)
    log.info("Servidor Biblo MCP Stdio iniciado. Aguardando mensagens JSON-RPC...")

    loop = asyncio.get_running_loop()

    while True:
        try:
            line = await loop.run_in_executor(None, sys.stdin.readline)
            if not line:
                log.info("EOF recebido em stdin. Encerrando servidor Stdio.")
                break

            stripped = line.strip()
            if not stripped:
                continue

            response = await dispatcher.dispatch(stripped)
            if response is not None:
                out_line = json.dumps(response, ensure_ascii=False) + "\n"
                sys.stdout.write(out_line)
                sys.stdout.flush()
        except asyncio.CancelledError:
            log.info("Operação cancelada. Encerrando...")
            break
        except Exception as e:
            log.exception("Erro inesperado no loop stdio: %s", e)
