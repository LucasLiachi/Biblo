"""Ferramentas MCP de escrita atômica, inserção incremental e criação de notas no Biblo."""

import re
import unicodedata
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

# Importa app.mcp primeiro para garantir inicialização de shims
import app.mcp  # noqa: F401
from app.mcp.protocol import INVALID_PARAMS, McpError
from app.services.library_fs import (
    DOCUMENT_EXTENSIONS,
    atomic_write_file,
    compute_file_etag,
    relative_to_root,
    require_inside_library,
    resolve_safe_path,
    unique_path,
)

try:
    from app.config import settings
    DEFAULT_ROOT = settings.LIBRARIES_ROOT
except Exception:
    import os
    DEFAULT_ROOT = Path(os.environ.get("LIBRARIES_ROOT", "/bibliotecas"))

try:
    from app.services.indexer import get_indexer
except Exception:
    def get_indexer():  # type: ignore[no-redef]
        return None


def _get_root(custom_root: Path | None = None) -> Path:
    return custom_root or DEFAULT_ROOT


def _notify_indexer(target: Path) -> None:
    indexer = get_indexer()
    if indexer is not None:
        try:
            indexer.notify(str(target))
        except Exception:
            pass


def _slugify(text: str) -> str:
    """Gera um slug limpo para nomes de arquivo a partir de um título."""
    normalized = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", normalized).strip("-").lower()
    return slug or "nota"


async def tool_write_note(
    path: str,
    content: str,
    expected_etag: str | None = None,
    create_only: bool = False,
    libraries_root: Path | None = None,
) -> dict[str, Any]:
    """Cria ou atualiza uma nota atomicamente com controle estrito de concorrência."""
    root = _get_root(libraries_root)

    try:
        require_inside_library(path)
        target = resolve_safe_path(root, path, must_exist=False, allow_dir=False)
        if target.suffix.lower() not in DOCUMENT_EXTENSIONS:
            raise McpError(
                INVALID_PARAMS,
                f"Extensão inválida para nota: '{target.suffix}'. Permitidos: {', '.join(DOCUMENT_EXTENSIONS)}",
            )
    except McpError:
        raise
    except Exception as e:
        detail = getattr(e, "detail", str(e))
        raise McpError(INVALID_PARAMS, f"Caminho inválido '{path}': {detail}") from e

    # Validação de create_only
    if create_only and target.exists():
        raise McpError(
            INVALID_PARAMS,
            f"Arquivo '{path}' já existe e create_only=True foi solicitado.",
            data={"conflict": "already_exists"},
        )

    # Validação de concorrência com expected_etag
    if expected_etag is not None:
        if not target.exists():
            raise McpError(
                INVALID_PARAMS,
                f"Arquivo '{path}' não existe no disco para verificação de expected_etag.",
                data={"conflict": "not_found"},
            )
        current_etag = compute_file_etag(target)
        clean_expected = expected_etag.strip().strip('"')
        if current_etag != clean_expected:
            raise McpError(
                INVALID_PARAMS,
                f"Conflito de concorrência: o arquivo foi alterado (esperado: {clean_expected}, atual: {current_etag}).",
                data={"conflict": "etag_mismatch", "current_etag": current_etag},
            )

    new_etag = atomic_write_file(target, content)
    _notify_indexer(target)
    rel = relative_to_root(root, target)
    return {"status": "ok", "path": rel, "etag": new_etag}


async def tool_append_note(
    path: str,
    content: str,
    heading: str | None = None,
    libraries_root: Path | None = None,
) -> dict[str, Any]:
    """Adiciona conteúdo incremental ao final de uma nota ou sob um cabeçalho Markdown."""
    root = _get_root(libraries_root)

    try:
        require_inside_library(path)
        target = resolve_safe_path(root, path, must_exist=True, allow_dir=False)
        if target.suffix.lower() not in DOCUMENT_EXTENSIONS:
            raise McpError(INVALID_PARAMS, f"Documento '{path}' não é editável.")
    except McpError:
        raise
    except Exception as e:
        detail = getattr(e, "detail", str(e))
        raise McpError(INVALID_PARAMS, f"Erro ao acessar nota '{path}': {detail}") from e

    existing_text = target.read_text(encoding="utf-8", errors="replace")

    if not heading or not heading.strip():
        # Anexa diretamente ao fim do arquivo
        base = existing_text.rstrip()
        new_text = f"{base}\n\n{content.strip()}\n" if base else f"{content.strip()}\n"
    else:
        heading_clean = heading.strip()
        # Normaliza heading para garantir formato '# ...' se enviado sem '#'
        if not heading_clean.startswith("#"):
            heading_target = f"## {heading_clean}"
        else:
            heading_target = heading_clean

        m = re.match(r"^(#{1,6})\s*", heading_target)
        level = len(m.group(1)) if m else 2

        lines = existing_text.splitlines()
        heading_idx = -1
        for idx, line in enumerate(lines):
            if line.strip().lower() == heading_target.lower():
                heading_idx = idx
                break

        if heading_idx != -1:
            # Encontra onde termina a seção deste cabeçalho
            insert_idx = len(lines)
            for idx in range(heading_idx + 1, len(lines)):
                next_line = lines[idx].strip()
                if next_line.startswith("#"):
                    m_next = re.match(r"^(#{1,6})\s*", next_line)
                    if m_next and len(m_next.group(1)) <= level:
                        insert_idx = idx
                        break

            # Insere o conteúdo antes do próximo cabeçalho ou no fim
            before = lines[:insert_idx]
            after = lines[insert_idx:]
            new_lines = before + ["", content.strip(), ""] + after
            new_text = "\n".join(new_lines).strip() + "\n"
        else:
            # Cabeçalho não encontrado: anexa a nova seção ao final
            base = existing_text.rstrip()
            addition = f"{heading_target}\n\n{content.strip()}"
            new_text = f"{base}\n\n{addition}\n" if base else f"{addition}\n"

    new_etag = atomic_write_file(target, new_text)
    _notify_indexer(target)
    rel = relative_to_root(root, target)
    return {"status": "ok", "path": rel, "etag": new_etag}


async def tool_create_atomic_note(
    library: str,
    title: str,
    content: str,
    folder: str | None = None,
    links: list[str] | None = None,
    tags: list[str] | None = None,
    libraries_root: Path | None = None,
) -> dict[str, Any]:
    """Cria uma nova nota atômica estruturada com metadados e conexões no Biblo."""
    root = _get_root(libraries_root)

    if not library or not library.strip():
        raise McpError(INVALID_PARAMS, "O parâmetro 'library' é obrigatório.")
    if not title or not title.strip():
        raise McpError(INVALID_PARAMS, "O parâmetro 'title' é obrigatório.")

    slug = _slugify(title)
    filename = f"{slug}.md"

    folder_clean = folder.strip("/").strip() if folder else ""
    rel_dir = f"{library.strip('/')}/{folder_clean}" if folder_clean else library.strip("/")
    rel_path = f"{rel_dir}/{filename}"

    try:
        require_inside_library(rel_path)
        target = resolve_safe_path(root, rel_path, must_exist=False, allow_dir=False)
        target = unique_path(target)
    except Exception as e:
        detail = getattr(e, "detail", str(e))
        raise McpError(INVALID_PARAMS, f"Erro ao criar caminho para nota: {detail}") from e

    # Constrói o corpo da nota com frontmatter
    now_iso = datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S")
    tags_list = tags or []
    tags_formatted = ", ".join(f'"{t.strip()}"' for t in tags_list if t.strip())

    sections = [
        "---",
        f'title: "{title.strip()}"',
        f'date: "{now_iso}"',
    ]
    if tags_formatted:
        sections.append(f"tags: [{tags_formatted}]")
    sections.extend([
        "---",
        "",
        f"# {title.strip()}",
        "",
        content.strip(),
    ])

    if links:
        sections.extend([
            "",
            "## Conexões",
        ])
        for link in links:
            l_clean = link.strip().lstrip("[").rstrip("]")
            if l_clean:
                sections.append(f"- [[{l_clean}]]")

    body = "\n".join(sections).strip() + "\n"
    new_etag = atomic_write_file(target, body)
    _notify_indexer(target)
    rel = relative_to_root(root, target)
    return {"status": "ok", "path": rel, "etag": new_etag, "title": title.strip()}


def register_write_tools(dispatcher: Any, libraries_root: Path | None = None) -> None:
    """Registra as ferramentas de escrita e atomicidade no dispatcher MCP."""
    dispatcher.register_tool(
        name="biblo_write_note",
        description="Cria ou atualiza uma nota atomicamente com controle de concorrência via ETag.",
        input_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Caminho relativo da nota (ex: 'Principal/Ideia.md')."},
                "content": {"type": "string", "description": "Conteúdo integral a gravar."},
                "expected_etag": {"type": "string", "description": "ETag atual para evitar conflitos de concorrência."},
                "create_only": {"type": "boolean", "description": "Se verdadeiro, falha se o arquivo já existir."},
            },
            "required": ["path", "content"],
        },
        handler=lambda path, content, expected_etag=None, create_only=False: tool_write_note(
            path, content, expected_etag, create_only, libraries_root
        ),
    )

    dispatcher.register_tool(
        name="biblo_append_note",
        description="Adiciona conteúdo incremental ao final de uma nota ou sob uma seção/cabeçalho.",
        input_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Caminho relativo da nota."},
                "content": {"type": "string", "description": "Texto incremental a adicionar."},
                "heading": {"type": "string", "description": "Cabeçalho onde inserir (ex: '## Descobertas')."},
            },
            "required": ["path", "content"],
        },
        handler=lambda path, content, heading=None: tool_append_note(
            path, content, heading, libraries_root
        ),
    )

    dispatcher.register_tool(
        name="biblo_create_atomic_note",
        description="Cria uma nova nota atômica no Biblo com título, metadados e conexões [[wikilinks]].",
        input_schema={
            "type": "object",
            "properties": {
                "library": {"type": "string", "description": "Biblioteca onde a nota será criada."},
                "title": {"type": "string", "description": "Título da nota."},
                "content": {"type": "string", "description": "Conteúdo principal da nota."},
                "folder": {"type": "string", "description": "Subpasta opcional dentro da biblioteca."},
                "links": {"type": "array", "items": {"type": "string"}, "description": "Notas para conectar via [[wikilink]]."},
                "tags": {"type": "array", "items": {"type": "string"}, "description": "Tags para categorização."},
            },
            "required": ["library", "title", "content"],
        },
        handler=lambda library, title, content, folder=None, links=None, tags=None: tool_create_atomic_note(
            library, title, content, folder, links, tags, libraries_root
        ),
    )

