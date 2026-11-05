"""Leitura do vault (somente leitura) e checagem do CONTRATO § 3, § 6 e § 7. Sem banco, sem escrita em disco."""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app.importer.mapping import AREA_FOLDER_MAP, map_parts
from app.services import notes_shared

MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024  # K1: o CHECK de attachments.size_bytes é 52428800

HARD = "bloqueante"  # não entra sem --include-nonconforming (ou nunca, se o schema recusa)
SOFT = "aviso"  # entra, mas fica listada

NOTE_NAME_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})_([A-Z]{2,5})_([A-Z]{2,5})_(CORE|SUPPORT|TEMP)_(?P<concept>.+)_v(\d{2,})$")
HEADER_RE = re.compile(r"^>\s*\*\*(Título|Tags|Grande Área|Subárea|Tipo|Resumo|Peso em Provas|Nível):\*\*\s*(.*?)\s*$", re.M)
REQUIRED_HEADER = ("Título", "Tags", "Grande Área", "Subárea", "Tipo", "Resumo")
LEGACY_HEADER = ("Peso em Provas", "Nível")
REQUIRED_FRONTMATTER = ("id_criacao", "tipo", "fontes", "tags")
NOTE_TYPES = {"literatura", "permanente", "moc", "rascunho"}
H1_RE = re.compile(r"^#\s+(.+?)\s*#*\s*$", re.M)
FM_KEY_RE = re.compile(r"^([A-Za-z_][\w-]*):(?:\s+(.*)|\s*)$")


# Em imagem enxuta o /etc/mime.types não existe: os formatos do vault ficam explícitos.
OFFICE_MIME = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "rtf": "application/rtf",
    "py": "text/x-python",
}


def path_segment_error(value: str | None, what: str) -> str | None:
    """Regra dos CHECK do schema (notes_shared) + nome com byte inválido (surrogate de nome não UTF-8) é nome inválido."""
    if value is not None and any("\ud800" <= ch <= "\udfff" for ch in value):
        return f"{what} contém byte que não é UTF-8 válido."
    return notes_shared.path_segment_error(value, what)


@dataclass
class Violation:
    code: str
    severity: str
    message: str


@dataclass
class VaultNote:
    rel: str  # caminho no vault, ex.: knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial/x.md
    folder: str  # caminho da pasta, sem barra final
    slug: str
    title: str
    frontmatter: dict[str, Any]
    body: str
    body_hash: str
    area: str | None
    subarea: str | None
    tags: list[str]
    is_moc: bool
    text: str  # arquivo inteiro (frontmatter + corpo): onde se procuram referências a anexos
    violations: list[Violation] = field(default_factory=list)
    dest_rel: str = ""  # caminho de destino (igual a `rel`, salvo pasta legada mapeada)
    mapped: bool = False
    # Só a importação de bibliotecas legadas (principal.py) preenche estes campos; o second-brain os deixa no padrão.
    archived: bool = False  # entra com status 'arquivada'
    message: str = ""  # mensagem da revisão de importação (padrão: "Importação do second-brain: <rel>")
    aliases: list[str] = field(default_factory=list)  # nomes antigos pelos quais outras notas a citam em [[wikilink]]
    explicit_attachments: list[str] = field(default_factory=list)  # destino (pasta/nome) dos anexos ligados à nota

    @property
    def blocked(self) -> bool:
        return any(v.severity == HARD for v in self.violations)


@dataclass
class VaultAttachment:
    rel: str
    folder: str
    name: str
    size: int
    sha256: str
    path: Path
    violations: list[Violation] = field(default_factory=list)
    dest_rel: str = ""
    mapped: bool = False
    mime: str | None = None  # explícito (importação legada); None = detecta pelo conteúdo
    aliases: list[str] = field(default_factory=list)  # caminhos/nomes antigos pelos quais as notas citam o anexo

    @property
    def too_big(self) -> bool:
        return self.size > MAX_ATTACHMENT_BYTES

    @property
    def blocked(self) -> bool:
        return any(v.severity == HARD for v in self.violations)


@dataclass
class Skipped:
    rel: str
    reason: str


@dataclass
class Taxonomy:
    """Pastas do CONTRATO § 7 como estão no banco: pasta da área → (código, {pasta da subárea → código})."""

    areas: dict[str, tuple[str, dict[str, str]]]


@dataclass
class VaultScan:
    notes: list[VaultNote] = field(default_factory=list)
    attachments: list[VaultAttachment] = field(default_factory=list)
    skipped: list[Skipped] = field(default_factory=list)  # não são conhecimento (placeholders, links simbólicos…)
    unreadable: list[Skipped] = field(default_factory=list)


# ── Frontmatter (subconjunto de YAML que o CONTRATO § 6 usa) ───────────────────────────────────────────────


def _scalar(raw: str) -> Any:
    raw = raw.strip()
    if raw[:1] in '[{"':
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            if raw.startswith("[") and raw.endswith("]"):
                return [_scalar(p) for p in raw[1:-1].split(",") if p.strip()]
            return raw
    if len(raw) >= 2 and raw[0] == raw[-1] == "'":
        return raw[1:-1]
    return raw  # números ficam texto: id_criacao é um identificador, não uma quantidade


def _pg_unsafe(value: Any) -> str | None:
    """Motivo se há NUL em texto (NaN/Infinity já caem no json.dumps); None se está ok."""
    if isinstance(value, str):
        return "contém NUL (\\u0000)" if "\x00" in value else None
    if isinstance(value, dict):
        for k, v in value.items():
            if bad := _pg_unsafe(k) or _pg_unsafe(v):
                return bad
    elif isinstance(value, list):
        for v in value:
            if bad := _pg_unsafe(v):
                return bad
    return None


def split_frontmatter(text: str) -> tuple[dict[str, Any] | None, str]:
    """(frontmatter, corpo). Sem frontmatter válido → (None, texto inteiro): nada é descartado."""
    lines = text.split("\n")
    if not lines or lines[0].rstrip("\r") != "---":
        return None, text
    end = next((i for i in range(1, len(lines)) if lines[i].rstrip("\r") in ("---", "...")), None)
    if end is None:
        return None, text
    data: dict[str, Any] = {}
    key: str | None = None
    for line in (ln.rstrip("\r") for ln in lines[1:end]):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if key and re.match(r"^\s+-\s*(.*)$", line):
            item = re.match(r"^\s+-\s*(.*)$", line)
            assert item is not None
            if not isinstance(data[key], list):
                data[key] = []
            data[key].append(_scalar(item.group(1)))
            continue
        m = FM_KEY_RE.match(line)
        if not m:
            return None, text
        key = m.group(1)
        data[key] = _scalar(m.group(2)) if m.group(2) else ""
    if not data:
        return None, text
    return data, "\n".join(lines[end + 1 :])


def header_fields(body: str) -> dict[str, str]:
    return {m.group(1): m.group(2) for m in HEADER_RE.finditer(body[:4000])}


def normalize_tag(tag: str) -> str:
    return re.sub(r"\s+", "-", tag.strip().lstrip("#").strip().lower())


def collect_tags(frontmatter: dict[str, Any] | None, header: dict[str, str]) -> list[str]:
    raw: list[str] = []
    fm_tags = (frontmatter or {}).get("tags")
    if isinstance(fm_tags, list):
        raw += [str(t) for t in fm_tags]
    elif isinstance(fm_tags, str) and fm_tags:
        raw += fm_tags.split(",")
    if header.get("Tags"):
        raw += header["Tags"].split(",")
    seen: dict[str, None] = {}
    for t in raw:
        n = normalize_tag(t)
        if n and n != "[]":
            seen.setdefault(n, None)
    return list(seen)


# ── Notas ──────────────────────────────────────────────────────────────────────────────────────────────────


def _taxonomy_violations(
    parts: tuple[str, ...], taxonomy: Taxonomy, severity: str
) -> tuple[str | None, str | None, list[Violation]]:
    """`parts` = pastas abaixo de knowledge/ ou recursos/. Devolve (área, subárea, violações)."""
    out: list[Violation] = []
    if not parts:
        return None, None, out
    area = taxonomy.areas.get(parts[0])
    if area is None:
        mapped = AREA_FOLDER_MAP.get(parts[0])
        if mapped in taxonomy.areas and len(parts) > 1:  # área legada já mapeada: o problema é a subárea
            msg = f"A pasta '{parts[1]}' não é subárea de {mapped} no CONTRATO § 7 e não tem equivalente na tabela de mapeamento."
            out.append(Violation("area_fora_da_taxonomia", severity, msg))
            return None, None, out
        code = parts[0].split("_", 1)[0]
        twin = next((f for f, (c, _) in taxonomy.areas.items() if c == code), None)
        hint = f" Provável duplicata de '{twin}' (mesmo código {code})." if twin else ""
        out.append(Violation("area_fora_da_taxonomia", severity, f"A pasta '{parts[0]}' não é uma área do CONTRATO § 7.{hint}"))
        return None, None, out
    code, subs = area
    if len(parts) < 2:
        return code, None, out
    sub = subs.get(parts[1])
    if sub is None:
        out.append(
            Violation("subarea_fora_da_taxonomia", severity, f"A pasta '{parts[1]}' não é subárea de {parts[0]} no CONTRATO § 7.")
        )
        return code, None, out
    return code, sub, out


def _folder_name_violations(parts: tuple[str, ...]) -> list[Violation]:
    for p in parts:
        if msg := path_segment_error(p, f"O nome de pasta '{p}'"):
            return [Violation("nome_de_pasta_invalido", HARD, msg)]
    return []


def _name_violations(stem: str, area: str | None, sub: str | None) -> list[Violation]:
    m = NOTE_NAME_RE.match(stem)
    if not m:
        return [
            Violation("nome_fora_do_contrato", SOFT, "Nome fora de YYYY-MM-DD_AREA_SUBAREA_TIPO_conceito_vNN (CONTRATO § 6).")
        ]
    out: list[Violation] = []
    concept = m.group("concept")
    if (
        len(concept) > 60
        or concept.startswith("-")
        or concept.endswith("-")
        or "--" in concept
        or not re.fullmatch(r"[a-z0-9-]+", concept)
    ):
        out.append(
            Violation(
                "slug_do_conceito_invalido",
                SOFT,
                f"Conceito '{concept}' fora de kebab-case ≤ 60 caracteres (acento perdido ou hífens soltos).",
            )
        )
    if (area and m.group(4) != area) or (sub and m.group(5) != sub):
        out.append(Violation("nome_diverge_da_pasta", SOFT, f"O nome diz {m.group(4)}/{m.group(5)}, a pasta diz {area}/{sub}."))
    return out


def build_note(
    root: Path,
    path: Path,
    taxonomy: Taxonomy | None,
    *,
    dest_parts: tuple[str, ...] | None = None,
    slug: str | None = None,
) -> VaultNote | Skipped:
    """`dest_parts`/`slug` (importação legada) substituem pasta e nome do caminho; a checagem do CONTRATO é a mesma."""
    rel = path.relative_to(root).as_posix()
    try:
        text = path.read_bytes().decode("utf-8")
    except UnicodeDecodeError:
        return Skipped(rel, "arquivo não é UTF-8 válido")
    if "\x00" in text:
        return Skipped(rel, "contém o caractere NUL, que o Postgres não guarda")
    src_parts = tuple(Path(rel).parts[1:-1])  # abaixo de knowledge/
    if dest_parts is not None:
        parts = dest_parts
        src_parts = ()
    else:
        parts = map_parts(src_parts, taxonomy) if taxonomy is not None else src_parts  # pastas legadas → do CONTRATO
    stem = slug or path.stem
    folder = "/".join(("knowledge", *parts))
    violations = _folder_name_violations(parts)
    if msg := path_segment_error(stem, "O slug"):
        violations.append(Violation("slug_invalido", HARD, msg))

    fm, body = split_frontmatter(text)
    if fm is not None:
        try:
            json.dumps(fm, allow_nan=False)
        except ValueError:
            return Skipped(rel, "frontmatter ilegível (contém NaN ou Infinity, que o Postgres recusa)")
        if bad := _pg_unsafe(fm):
            return Skipped(rel, f"frontmatter ilegível ({bad}; o Postgres recusa)")
    header = header_fields(body)
    is_moc = stem.startswith("indice-")
    area = sub = None
    if taxonomy is not None:
        area, sub, tv = _taxonomy_violations(parts, taxonomy, HARD)
        violations += tv
        if not is_moc:
            if len(parts) != 2:
                violations.append(
                    Violation("fora_de_area_subarea", SOFT, "Nota fora de knowledge/<AREA>/<SUBAREA>/ (CONTRATO § 3).")
                )
            violations += _name_violations(stem, area, sub)
            if fm is None and text.split("\n", 1)[0].rstrip("\r") == "---":
                msg = "Há um bloco '---' no início, mas o importador não o interpretou."
                violations.append(Violation("frontmatter_nao_interpretado", SOFT, msg))
            elif fm is None:
                violations.append(Violation("frontmatter_ausente", SOFT, "Sem frontmatter YAML (CONTRATO § 6)."))
            else:
                missing = [k for k in REQUIRED_FRONTMATTER if k not in fm]
                if missing:
                    violations.append(Violation("frontmatter_incompleto", SOFT, "Faltam no frontmatter: " + ", ".join(missing)))
                if "tipo" in fm and fm["tipo"] not in NOTE_TYPES:
                    violations.append(Violation("tipo_invalido", SOFT, f"tipo '{fm['tipo']}' não é um de {sorted(NOTE_TYPES)}."))
            missing_h = [k for k in REQUIRED_HEADER if k not in header]
            if missing_h:
                violations.append(Violation("cabecalho_incompleto", SOFT, "Faltam no cabeçalho: " + ", ".join(missing_h)))
            for k in LEGACY_HEADER:
                if k in header:
                    violations.append(Violation("campo_legado", SOFT, f"Campo legado proibido no cabeçalho: {k}."))
            if (area and header.get("Grande Área") not in (None, area)) or (sub and header.get("Subárea") not in (None, sub)):
                violations.append(
                    Violation(
                        "cabecalho_diverge_da_pasta",
                        SOFT,
                        f"Cabeçalho {header.get('Grande Área')}/{header.get('Subárea')}, pasta {area}/{sub}.",
                    )
                )

    title = header.get("Título") or (fm or {}).get("title")
    if not isinstance(title, str) or not title.strip():
        h1 = H1_RE.search(body)
        title = h1.group(1) if h1 else stem
    return VaultNote(
        rel=rel,
        folder=folder,
        slug=stem,
        title=title.strip(),
        frontmatter=fm or {},
        body=body,
        body_hash=hashlib.sha256(body.encode("utf-8")).hexdigest(),
        area=area,
        subarea=sub,
        tags=collect_tags(fm, header),
        is_moc=is_moc,
        text=text,
        violations=violations,
        dest_rel=f"{folder}/{stem}{path.suffix}" if slug else f"{folder}/{path.name}",
        mapped=parts != src_parts,
    )


# ── Anexos ─────────────────────────────────────────────────────────────────────────────────────────────────


def sniff_mime(path: Path, name: str) -> tuple[str, str | None]:
    """(mime, aviso). O conteúdo manda; a extensão só desempata o que o conteúdo não distingue."""
    import mimetypes

    with path.open("rb") as fh:
        head = fh.read(2048)
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    by_ext = OFFICE_MIME.get(ext) or mimetypes.guess_type(name)[0]
    signatures: list[tuple[bytes, str]] = [
        (b"%PDF-", "application/pdf"),
        (b"\x89PNG\r\n\x1a\n", "image/png"),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"GIF8", "image/gif"),
        (b"{\\rtf", "application/rtf"),
    ]
    for sig, mime in signatures:
        if head.startswith(sig):
            return mime, (f"extensão .{ext} diverge do conteúdo ({mime})" if by_ext and by_ext != mime else None)
    if head.startswith(b"PK\x03\x04"):
        return (by_ext if ext in ("docx", "xlsx", "pptx", "zip", "epub") and by_ext else "application/zip"), None
    binary_ext = (by_ext or "").split("/")[0] in ("image", "audio", "video") or ext in ("pdf", "docx", "xlsx", "pptx")
    if binary_ext:
        return "application/octet-stream", f"conteúdo não confere com a extensão .{ext}"
    try:
        head.decode("utf-8")
    except UnicodeDecodeError as exc:
        if exc.start < len(head) - 4:  # senão é só um caractere cortado no fim da amostra
            return "application/octet-stream", None
    if ext == "md":
        return "text/markdown", None
    return (by_ext if by_ext and re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", by_ext) else "text/plain"), None


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def build_attachment(
    root: Path,
    path: Path,
    taxonomy: Taxonomy | None,
    *,
    dest_parts: tuple[str, ...] | None = None,
    name: str | None = None,
) -> VaultAttachment:
    rel = path.relative_to(root).as_posix()
    src_parts = tuple(Path(rel).parts[1:-1])
    if dest_parts is not None:  # importação legada: destino explícito
        parts, src_parts = dest_parts, ()
    else:
        parts = map_parts(src_parts, taxonomy) if taxonomy is not None else src_parts  # pastas legadas → do CONTRATO
    name = name or path.name
    size = path.stat().st_size
    att = VaultAttachment(
        rel=rel,
        folder="/".join(("recursos", *parts)),
        dest_rel="/".join(("recursos", *parts, name)),
        mapped=parts != src_parts,
        name=name,
        size=size,
        sha256="" if size > MAX_ATTACHMENT_BYTES else _sha256_file(path),
        path=path,
    )
    att.violations += _folder_name_violations(parts)
    if msg := path_segment_error(name, "O nome do anexo"):
        att.violations.append(Violation("nome_de_anexo_invalido", HARD, msg))
    if size > MAX_ATTACHMENT_BYTES:
        att.violations.append(
            Violation("anexo_grande_demais", HARD, f"{size / 1024 / 1024:.1f} MB passa do limite de 50 MB (spec K1).")
        )
    if taxonomy is not None:
        _, _, tv = _taxonomy_violations(parts, taxonomy, HARD)
        att.violations += tv
    return att


# ── Varredura ──────────────────────────────────────────────────────────────────────────────────────────────


def _walk(base: Path, root: Path, skipped: list[Skipped]) -> Iterator[Path]:
    """Arquivos sob `base`, em ordem estável. Diretórios link simbólico ou ocultos não entram e ficam em `skipped`."""
    for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
        keep: list[str] = []
        for d in sorted(dirnames):
            full = Path(dirpath) / d
            rel = full.relative_to(root).as_posix()
            if full.is_symlink():
                skipped.append(Skipped(rel, "diretório link simbólico não é seguido"))
            elif d.startswith("."):
                skipped.append(Skipped(rel, "diretório oculto não entra"))
            else:
                keep.append(d)
        dirnames[:] = keep
        for name in sorted(filenames):
            yield Path(dirpath) / name


def scan_vault(root: Path, taxonomy: Taxonomy | None) -> VaultScan:
    """Lê `knowledge/` (notas) e `recursos/` (anexos). `.obsidian/`, `inbox/` e arquivos ocultos não entram."""
    scan = VaultScan()
    for sub in ("knowledge", "recursos"):
        base = root / sub
        if base.is_symlink():
            scan.skipped.append(Skipped(sub, "recusada: a pasta é um link simbólico"))
            continue
        if not base.is_dir():
            scan.skipped.append(Skipped(sub, "pasta ausente no vault"))
            continue
        for path in _walk(base, root, scan.skipped):
            rel = path.relative_to(root).as_posix()
            if path.is_symlink():
                scan.skipped.append(Skipped(rel, "link simbólico não é seguido"))
            elif path.name.startswith("."):
                scan.skipped.append(Skipped(rel, "arquivo oculto (placeholder)"))
            elif sub == "knowledge":
                if path.suffix.lower() != ".md":
                    scan.skipped.append(Skipped(rel, "em knowledge/ só entram notas .md"))
                    continue
                try:
                    built = build_note(root, path, taxonomy)
                except (ValueError, RecursionError) as exc:  # frontmatter hostil: a nota é relatada, o lote segue
                    built = Skipped(rel, f"frontmatter ilegível ({type(exc).__name__})")
                (scan.unreadable if isinstance(built, Skipped) else scan.notes).append(built)  # type: ignore[arg-type]
            else:
                scan.attachments.append(build_attachment(root, path, taxonomy))
    return scan
