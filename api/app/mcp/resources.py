"""Manipuladores de Recursos (Resources) MCP para o Biblo.

Expõe o esquema biblo://{library}/{path} para leitura direta de notas e documentos.
"""

from pathlib import Path
from urllib.parse import unquote, urlparse

# Importa app.mcp primeiro para garantir shims de compatibilidade
import app.mcp  # noqa: F401
from app.mcp.protocol import INVALID_PARAMS, McpError
from app.services.library_fs import (
    DOCUMENT_EXTENSIONS,
    require_inside_library,
    resolve_safe_path,
)

try:
    from app.config import settings
    DEFAULT_ROOT = settings.LIBRARIES_ROOT
except Exception:
    import os
    DEFAULT_ROOT = Path(os.environ.get("LIBRARIES_ROOT", "/bibliotecas"))


def parse_biblo_uri(uri: str) -> str:
    """Extrai o caminho relativo dentro das bibliotecas a partir de uma URI biblo://.

    Exemplo:
        'biblo://Principal/Notas/Ideia.md' -> 'Principal/Notas/Ideia.md'
    """
    if not uri.startswith("biblo://"):
        raise McpError(INVALID_PARAMS, f"Esquema de URI inválido (esperado 'biblo://'): {uri}")

    parsed = urlparse(uri)
    library = parsed.netloc
    raw_path = parsed.path.lstrip("/")

    if not library:
        raise McpError(INVALID_PARAMS, f"Biblioteca não informada na URI: {uri}")

    rel_path = f"{library}/{raw_path}" if raw_path else library
    return unquote(rel_path)


async def read_resource_handler(uri: str, libraries_root: Path | None = None) -> str:
    """Lê o conteúdo textual de um recurso biblo://."""
    root = libraries_root or DEFAULT_ROOT
    rel_path = parse_biblo_uri(uri)

    try:
        require_inside_library(rel_path)
        target = resolve_safe_path(root, rel_path, must_exist=True, allow_dir=False)
        if target.suffix.lower() not in DOCUMENT_EXTENSIONS:
            raise McpError(INVALID_PARAMS, f"Recurso '{rel_path}' não é um documento textual legível.")
        return target.read_text(encoding="utf-8", errors="replace")
    except McpError:
        raise
    except Exception as e:
        detail = getattr(e, "detail", str(e))
        raise McpError(INVALID_PARAMS, f"Erro ao acessar recurso '{uri}': {detail}") from e

