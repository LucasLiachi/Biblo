"""Plano e execução da importação (KB-T07). Dry-run só lê; --apply grava uma transação por item.

Ordem: biblioteca → pastas → anexos → notas (cada uma na sua transação) → derivados (tags, links, anexos citados),
estes só depois de tudo importado, para os alvos existirem. Reaproveita folders_service, notes_service e revisions.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import asyncpg

from app.importer.mapping import map_link_key
from app.importer.vault import (
    HARD,
    SOFT,
    Taxonomy,
    VaultAttachment,
    VaultNote,
    VaultScan,
    scan_vault,
    sniff_mime,
)
from app.services import folders_service, notes_service
from app.services.notes_shared import lock_for_write
from app.services.parser import WIKILINK_RE, normalize_link_target, strip_code
from app.services.revisions import add_revision

AUTHOR = "importacao"
#: o schema recusa estes casos: nem --include-nonconforming os grava
NEVER_IMPORTABLE = {"anexo_grande_demais", "nome_de_anexo_invalido", "nome_de_pasta_invalido", "slug_invalido"}
RECURSOS_REF_RE = re.compile(r"recursos/[^\s\"'`\]\)\|>,;]+")


@dataclass
class Options:
    apply: bool = False
    include_nonconforming: bool = False  # grava também o que tem violação bloqueante (exceto NEVER_IMPORTABLE)
    strict: bool = False  # não grava nem as notas só com aviso


@dataclass
class Report:
    data: dict[str, Any] = field(default_factory=dict)


def _importable(violations: list[Any], opts: Options) -> bool:
    for v in violations:
        if v.code in NEVER_IMPORTABLE:
            return False
        if v.severity == HARD and not opts.include_nonconforming:
            return False
        if v.severity == SOFT and opts.strict:
            return False
    return True


def _violation_rows(kind: str, rel: str, violations: list[Any], importable: bool) -> list[dict[str, Any]]:
    action = "importado" if importable else "NÃO importado"
    return [
        {"tipo": kind, "caminho": rel, "codigo": v.code, "severidade": v.severity, "motivo": v.message, "acao": action}
        for v in violations
    ]


# ── Estado do banco ────────────────────────────────────────────────────────────────────────────────────────


async def load_taxonomy(conn: asyncpg.Connection) -> Taxonomy:
    areas: dict[str, tuple[str, dict[str, str]]] = {
        r["folder"]: (r["code"], {}) for r in await conn.fetch("SELECT code, folder FROM biblo.taxonomy_areas")
    }
    by_code = {code: subs for code, subs in areas.values()}
    for r in await conn.fetch("SELECT area_code, code, folder FROM biblo.taxonomy_subareas"):
        by_code[r["area_code"]][r["folder"]] = r["code"]
    return Taxonomy(areas)


@dataclass
class DbState:
    folders: dict[str, str] = field(default_factory=dict)  # path → id
    notes: dict[tuple[str, str], asyncpg.Record] = field(default_factory=dict)  # (pasta, slug) → linha
    attachments: dict[tuple[str, str], asyncpg.Record] = field(default_factory=dict)  # (pasta, nome) → linha


async def load_state(conn: asyncpg.Connection, library_id: str | None) -> DbState:
    state = DbState()
    if library_id is None:
        return state
    for r in await conn.fetch("SELECT id::text AS id, path FROM biblo.folders WHERE library_id = $1::uuid", library_id):
        state.folders[r["path"]] = r["id"]
    for r in await conn.fetch(
        "SELECT n.id::text AS id, n.slug, n.title, coalesce(f.path, '') AS folder, n.current_revision, n.content_hash,"
        " n.frontmatter::text AS frontmatter, n.status,"
        " (SELECT max(number) FROM biblo.note_revisions r WHERE r.note_id = n.id AND r.author = 'importacao') AS last_import,"
        " (SELECT r.message FROM biblo.note_revisions r WHERE r.note_id = n.id AND r.author = 'importacao'"
        "  ORDER BY r.number DESC LIMIT 1) AS last_message"
        " FROM biblo.notes n LEFT JOIN biblo.folders f ON f.id = n.folder_id WHERE n.library_id = $1::uuid",
        library_id,
    ):
        state.notes[(r["folder"], r["slug"])] = r
    for r in await conn.fetch(
        "SELECT a.id::text AS id, a.name, coalesce(f.path, '') AS folder, a.sha256, a.origin"
        " FROM biblo.attachments a LEFT JOIN biblo.folders f ON f.id = a.folder_id WHERE a.library_id = $1::uuid",
        library_id,
    ):
        state.attachments[(r["folder"], r["name"])] = r
    return state


def _missing_folders(paths: set[str], existing: dict[str, str]) -> set[str]:
    need: set[str] = set()
    for p in paths:
        parts = p.split("/") if p else []
        for i in range(1, len(parts) + 1):
            prefix = "/".join(parts[:i])
            if prefix not in existing:
                need.add(prefix)
    return need


async def ensure_folder(conn: asyncpg.Connection, library_id: str, path: str, created: list[str]) -> str | None:
    """Cria a cadeia de pastas que faltar. `created` recebe os caminhos novos (confirmados só se a transação fechar)."""
    if not path:
        return None
    parent_id: str | None = None
    prefix = ""
    for name in path.split("/"):
        prefix = f"{prefix}/{name}" if prefix else name
        row = await conn.fetchrow(
            "SELECT id::text AS id FROM biblo.folders WHERE library_id = $1::uuid AND path = $2", library_id, prefix
        )
        if row:
            parent_id = row["id"]
            continue
        folder = await folders_service.create_folder(conn, {"library_id": library_id, "parent_id": parent_id, "name": name})
        created.append(prefix)
        parent_id = folder["id"]
    return parent_id


# ── Decisão por item ───────────────────────────────────────────────────────────────────────────────────────


def _fm_equal(db_json: str, fm: dict[str, Any]) -> bool:
    return bool(json.loads(db_json) == fm)


async def decide_note(conn: asyncpg.Connection, note: VaultNote, row: asyncpg.Record | None) -> tuple[str, str]:
    """(ação, motivo): criar · atualizar · ignorar · conflito."""
    if row is None:
        return "criar", ""
    if row["content_hash"] == note.body_hash and _fm_equal(row["frontmatter"], note.frontmatter):
        return "ignorar", "igual"
    last = row["last_import"]
    if last is not None and not str(row["last_message"] or "").endswith(note.rel):
        return "conflito", "a nota do banco foi importada de outra origem do vault: nada foi sobrescrito"
    if last is not None and row["current_revision"] == last:
        return "atualizar", "corpo ou frontmatter mudou no vault"
    if last is not None:
        rev = await conn.fetchrow(
            "SELECT content_hash, frontmatter::text AS frontmatter FROM biblo.note_revisions"
            " WHERE note_id = $1::uuid AND number = $2",
            row["id"],
            last,
        )
        if rev and rev["content_hash"] == note.body_hash and _fm_equal(rev["frontmatter"], note.frontmatter):
            return "ignorar", "vault inalterado desde a importação; a nota foi editada no banco e fica como está"
    return "conflito", "a nota foi editada no banco depois da importação e o vault também mudou: nada foi sobrescrito"


def decide_attachment(att: VaultAttachment, row: asyncpg.Record | None) -> tuple[str, str]:
    if row is None:
        return "criar", ""
    if row["sha256"] == att.sha256:
        return "ignorar", "igual"
    if row["origin"] == f"importacao:{att.rel}":
        return "atualizar", "conteúdo mudou no vault"
    if str(row["origin"]).startswith("importacao:"):
        return "conflito", f"o anexo do banco foi importado de outra origem do vault ('{row['origin']}'): nada foi sobrescrito"
    return "conflito", f"já existe um anexo com esse nome vindo de '{row['origin']}' e com conteúdo diferente"


# ── Referências (wikilinks, embeds, anexos) ────────────────────────────────────────────────────────────────


@dataclass
class NoteRefs:
    links: dict[str, bool] = field(default_factory=dict)  # chave normalizada → só aparece em título de eixo?
    attachments: set[str] = field(default_factory=set)  # caminho (rel) do anexo citado
    broken_attachments: set[str] = field(default_factory=set)


@dataclass
class Resolver:
    notes: list[tuple[str, str, str]]  # (pasta, slug, título)
    attachments: dict[str, str]  # nome|caminho (destino ou de origem no vault) em minúsculas → caminho de destino
    attachment_paths: dict[str, str]  # caminho citável no texto (destino ou de origem) → caminho de destino
    note_aliases: dict[str, tuple[str, str]] = field(default_factory=dict)  # nome antigo (minúsculo) → (pasta, slug)

    def resolve_note(self, key: str) -> tuple[str, tuple[str, str] | None]:
        """('ok' | 'quebrado' | 'ambiguo', (pasta, slug) | None)."""
        hits: list[tuple[str, str]] = []
        if "/" in key:
            wanted = {key, map_link_key(key)}  # pasta legada no link → pasta do CONTRATO
            for folder, slug, _ in self.notes:
                full = f"{folder}/{slug}".lower() if folder else slug.lower()
                if any(full == k or full.endswith("/" + k) for k in wanted):
                    hits.append((folder, slug))
        else:
            hits = [(f, s) for f, s, _ in self.notes if s.lower() == key] or [
                (f, s) for f, s, t in self.notes if t.lower() == key
            ]
            if not hits and key in self.note_aliases:  # nome antigo da nota (importação legada)
                hits = [self.note_aliases[key]]
        if len(hits) == 1:
            return "ok", hits[0]
        return ("ambiguo" if hits else "quebrado"), None


def extract_refs(note: VaultNote, resolver: Resolver) -> NoteRefs:
    refs = NoteRefs()
    for line in strip_code(note.body).splitlines():
        heading = bool(re.match(r"\s{0,3}#{1,6}\s", line))
        for m in WIKILINK_RE.finditer(line):
            raw = m.group(1).strip()
            embed = m.start() > 0 and line[m.start() - 1] == "!"
            att = resolver.attachments.get(raw.lower())
            if att is not None:
                refs.attachments.add(att)
                continue
            if embed and re.search(r"\.[A-Za-z0-9]{2,5}$", raw) and not raw.lower().endswith((".md", ".markdown")):
                refs.broken_attachments.add(raw)
                continue
            key = normalize_link_target(raw)
            if key:
                refs.links[key] = refs.links.get(key, True) and heading
    refs.attachments.update(d for d in note.explicit_attachments if d in resolver.attachment_paths.values())
    for rel, dest in resolver.attachment_paths.items():
        if rel in note.text:
            refs.attachments.add(dest)
    for m in RECURSOS_REF_RE.finditer(note.text):
        cand = m.group(0).rstrip(".:")
        if not any(p.startswith(cand) for p in resolver.attachment_paths) and not any(
            cand.startswith(p) for p in resolver.attachment_paths
        ):
            refs.broken_attachments.add(cand)
    return refs


# ── Colisões e pastas sem mapeamento ──────────────────────────────────────────────────────────────────────────


def _collisions(items: list[tuple[str, str, str]]) -> dict[tuple[str, str, str], list[str]]:
    """Itens (pasta de destino, nome, origem no vault) que disputam o mesmo destino → as outras origens. Ninguém ganha."""
    groups: dict[tuple[str, str], list[str]] = {}
    for folder, name, rel in items:
        groups.setdefault((folder, name), []).append(rel)
    return {(f, nm, rel): [o for o in rels if o != rel] for (f, nm), rels in groups.items() if len(rels) > 1 for rel in rels}


def _collision_msg(others: list[str]) -> str:
    return "mesmo destino que " + ", ".join(sorted(others)) + ": nenhum dos dois foi importado, decida qual vale"


def _unmapped_folders(scan: VaultScan) -> list[dict[str, Any]]:
    """Pastas (do vault) fora da taxonomia e sem equivalente na tabela de mapeamento, com a contagem de itens."""
    out: dict[str, int] = {}
    items: list[VaultNote | VaultAttachment] = [*scan.notes, *scan.attachments]
    for item in items:
        if any(v.code in ("area_fora_da_taxonomia", "subarea_fora_da_taxonomia") for v in item.violations):
            folder = item.rel.rsplit("/", 1)[0]
            out[folder] = out.get(folder, 0) + 1
    return [
        {"pasta": f, "itens": c, "motivo": "sem equivalente exato na taxonomia (CONTRATO § 7): não mapeada, não importada"}
        for f, c in sorted(out.items())
    ]


# ── Execução ───────────────────────────────────────────────────────────────────────────────────────────────


def _err(rel: str, exc: Exception) -> dict[str, str]:
    detail = getattr(exc, "detail", None) or str(exc) or type(exc).__name__
    return {"caminho": rel, "erro": str(detail)[:300]}


ScanFn = Callable[[Path, Taxonomy | None], VaultScan]


async def run_import(
    pool: asyncpg.Pool,
    root: Path,
    library_slug: str,
    opts: Options | None = None,
    *,
    scan_fn: ScanFn | None = None,
) -> dict[str, Any]:
    """`scan_fn` (importação legada, principal.py) substitui a varredura do vault; o resto do fluxo é o mesmo."""
    opts = opts or Options()
    root = root.resolve()
    if not root.is_dir():
        raise SystemExit(f"Vault não encontrado: {root}")

    async with pool.acquire() as conn:
        lib = await conn.fetchrow("SELECT id::text AS id, contract_validation FROM biblo.libraries WHERE slug = $1", library_slug)
        contract = True if lib is None else bool(lib["contract_validation"])
        taxonomy = await load_taxonomy(conn) if contract else None
    scan: VaultScan = (scan_fn or scan_vault)(root, taxonomy)
    library_id: str | None = lib["id"] if lib else None
    library_created = False
    if library_id is None and opts.apply:
        async with pool.acquire() as conn, conn.transaction():
            created_lib = await folders_service.create_library(
                conn,
                {
                    "slug": library_slug,
                    "name": "Second Brain" if library_slug == "second-brain" else library_slug,
                    "description": "Importada do vault second-brain (KB-T07).",
                    "validate_contract": True,
                },
            )
        library_id, library_created = created_lib["id"], True
    async with pool.acquire() as conn:
        state = await load_state(conn, library_id)

    violations: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    created_folders: list[str] = []

    # anexos ───────────────────────────────────────────────
    att_out: dict[str, list[Any]] = {
        "criados": [],
        "atualizados": [],
        "ignorados_iguais": [],
        "conflitos": [],
        "nao_importados": [],
    }
    att_todo: list[tuple[VaultAttachment, str, str]] = []
    mapeadas: list[dict[str, Any]] = []
    att_collisions = _collisions([(a.folder, a.name, a.rel) for a in scan.attachments if _importable(a.violations, opts)])
    for att in scan.attachments:
        ok = _importable(att.violations, opts)
        violations += _violation_rows("anexo", att.rel, att.violations, ok)
        if att.mapped:
            mapeadas.append({"tipo": "anexo", "origem": att.rel, "destino": att.dest_rel, "importavel": ok})
        if not ok:
            att_out["nao_importados"].append({"caminho": att.rel, "motivo": "; ".join(v.message for v in att.violations)})
            continue
        if others := att_collisions.get((att.folder, att.name, att.rel)):
            att_out["conflitos"].append({"caminho": att.rel, "motivo": _collision_msg(others)})
            continue
        action, why = decide_attachment(att, state.attachments.get((att.folder, att.name)))
        if action == "conflito":
            att_out["conflitos"].append({"caminho": att.rel, "motivo": why})
        elif action == "ignorar":
            att_out["ignorados_iguais"].append(att.rel)
        else:
            att_todo.append((att, action, why))

    # notas ────────────────────────────────────────────────
    notes_out: dict[str, list[Any]] = {"criadas": [], "atualizadas": [], "ignoradas": [], "conflitos": [], "nao_importadas": []}
    note_todo: list[tuple[VaultNote, str]] = []
    synced: list[VaultNote] = []  # notas cujo conteúdo no banco == vault (entram na resolução de links)
    written: set[str] = set()  # criadas ou atualizadas agora: só estas têm tags/links/anexos reescritos
    note_collisions = _collisions([(n.folder, n.slug, n.rel) for n in scan.notes if _importable(n.violations, opts)])
    for n in scan.notes:
        ok = _importable(n.violations, opts)
        violations += _violation_rows("nota", n.rel, n.violations, ok)
        if n.mapped:
            mapeadas.append({"tipo": "nota", "origem": n.rel, "destino": n.dest_rel, "importavel": ok})
        if not ok:
            notes_out["nao_importadas"].append(
                {"caminho": n.rel, "motivo": "; ".join(v.message for v in n.violations if v.severity == HARD or opts.strict)}
            )
            continue
        if others := note_collisions.get((n.folder, n.slug, n.rel)):
            notes_out["conflitos"].append({"caminho": n.rel, "motivo": _collision_msg(others)})
            continue
        async with pool.acquire() as conn:
            action, why = await decide_note(conn, n, state.notes.get((n.folder, n.slug)))
        if action == "conflito":
            notes_out["conflitos"].append({"caminho": n.rel, "motivo": why})
        elif action == "ignorar":
            notes_out["ignoradas"].append({"caminho": n.rel, "motivo": why})
            if why == "igual":
                synced.append(n)
        else:
            note_todo.append((n, action))
    for u in scan.unreadable:
        notes_out["nao_importadas"].append({"caminho": u.rel, "motivo": u.reason})
        violations.append(
            {
                "tipo": "nota",
                "caminho": u.rel,
                "codigo": "ilegivel",
                "severidade": HARD,
                "motivo": u.reason,
                "acao": "NÃO importado",
            }
        )

    needed_dirs = {a.folder for a, _, _ in att_todo} | {n.folder for n, _ in note_todo}
    would_create_folders = sorted(_missing_folders(needed_dirs, state.folders))

    if opts.apply and library_id:
        lid = library_id
        for att, action, _ in att_todo:
            try:
                async with pool.acquire() as conn, conn.transaction():
                    local: list[str] = []
                    await _apply_attachment(conn, lid, att, action, local)
                created_folders += local
                att_out["criados" if action == "criar" else "atualizados"].append(att.rel)
            except Exception as exc:
                errors.append(_err(att.rel, exc))
        for n, action in note_todo:
            try:
                async with pool.acquire() as conn, conn.transaction():
                    local = []
                    await _apply_note(conn, lid, n, action, state.notes.get((n.folder, n.slug)), local)
                created_folders += local
                notes_out["criadas" if action == "criar" else "atualizadas"].append(n.rel)
                synced.append(n)
                written.add(n.rel)
            except Exception as exc:
                errors.append(_err(n.rel, exc))
    else:
        for att, action, _ in att_todo:
            att_out["criados" if action == "criar" else "atualizados"].append(att.rel)
        for n, action in note_todo:
            notes_out["criadas" if action == "criar" else "atualizadas"].append(n.rel)
            synced.append(n)

    # derivados (depois de tudo importado) ──────────────────
    final_notes = {k: (k[0], k[1], str(r["title"])) for k, r in state.notes.items()}
    for n, _ in note_todo:
        final_notes[(n.folder, n.slug)] = (n.folder, n.slug, n.title)
    for n in synced:
        final_notes[(n.folder, n.slug)] = (n.folder, n.slug, n.title)
    att_index: dict[str, str] = {}
    name_count: dict[str, int] = {}
    pairs = set(state.attachments) | {
        (a.folder, a.name)
        for a in scan.attachments
        if _importable(a.violations, opts) and (a.folder, a.name, a.rel) not in att_collisions
    }
    for folder, name in sorted(pairs):
        full = f"{folder}/{name}" if folder else name
        att_index[full.lower()] = full
        name_count[name.lower()] = name_count.get(name.lower(), 0) + 1
        att_index[name.lower()] = full
    for name, count in name_count.items():
        if count > 1:  # nome repetido em pastas diferentes: só o caminho completo resolve
            att_index.pop(name, None)
    text_paths = {v: v for v in att_index.values()}
    for a in scan.attachments:  # a nota cita o caminho que existe no vault, que pode ser o da pasta legada
        dest = a.dest_rel
        if a.mapped and dest in text_paths and (a.folder, a.name, a.rel) not in att_collisions:
            text_paths[a.rel] = dest
            att_index[a.rel.lower()] = dest
    for a in scan.attachments:  # nomes/caminhos antigos do anexo (importação legada)
        if (a.folder, a.name, a.rel) in att_collisions or (a.folder, a.name) not in pairs:
            continue
        for alias in a.aliases:
            att_index.setdefault(alias.lower(), a.dest_rel)
            text_paths.setdefault(alias, a.dest_rel)
    note_aliases = {al.lower(): (n.folder, n.slug) for n in scan.notes if (n.folder, n.slug) in final_notes for al in n.aliases}
    resolver = Resolver(list(final_notes.values()), att_index, text_paths, note_aliases)

    links_total = links_ok = links_ambiguous = 0
    broken: list[dict[str, Any]] = []
    broken_att: list[dict[str, str]] = []
    att_refs_ok = 0
    plan_links: dict[str, tuple[VaultNote, NoteRefs, dict[str, tuple[str, tuple[str, str] | None]]]] = {}
    for n in synced:
        refs = extract_refs(n, resolver)
        resolved = {key: resolver.resolve_note(key) for key in refs.links}
        plan_links[n.rel] = (n, refs, resolved)
        for key, (status, _) in resolved.items():
            links_total += 1
            if status == "ok":
                links_ok += 1
            else:
                links_ambiguous += status == "ambiguo"
                broken.append({"nota": n.rel, "alvo": key, "motivo": status, "em_titulo_de_eixo": refs.links[key]})
        att_refs_ok += len(refs.attachments)
        broken_att += [{"nota": n.rel, "alvo": b} for b in sorted(refs.broken_attachments)]

    if opts.apply and library_id:
        failed = await _write_derived(pool, library_id, {k: v for k, v in plan_links.items() if k in written}, errors)
        failed |= await _repair_links(pool, library_id, {k: v for k, v in plan_links.items() if k not in written}, errors)
        for rel in failed:  # só conta como resolvido o que de fato está no banco
            _, refs_f, resolved_f = plan_links[rel]
            links_ok -= sum(1 for status, _ in resolved_f.values() if status == "ok")
            att_refs_ok -= len(refs_f.attachments)

    sem_mapeamento = _unmapped_folders(scan)
    mapeadas.sort(key=lambda m: (m["tipo"] != "nota", m["origem"]))
    skipped_all = [{"caminho": s.rel, "motivo": s.reason} for s in scan.skipped]
    brk_eixo = sum(1 for b in broken if b["em_titulo_de_eixo"])
    folders_created = sorted(created_folders) if opts.apply else would_create_folders
    return {
        "modo": "apply" if opts.apply else "dry-run",
        "vault": str(root),
        "biblioteca": {"slug": library_slug, "existia": lib is not None, "criada": library_created, "valida_contrato": contract},
        "politica": {"include_nonconforming": opts.include_nonconforming, "strict": opts.strict},
        "resumo": {
            "notas": {
                "encontradas": len(scan.notes) + len(scan.unreadable),
                "criadas": len(notes_out["criadas"]),
                "atualizadas": len(notes_out["atualizadas"]),
                "ignoradas_iguais": sum(1 for i in notes_out["ignoradas"] if i["motivo"] == "igual"),
                "ignoradas_total": len(notes_out["ignoradas"]),
                "conflitos": len(notes_out["conflitos"]),
                "nao_importadas": len(notes_out["nao_importadas"]),
                "com_aviso_do_contrato": sum(1 for n in scan.notes if n.violations and not n.blocked),
            },
            "anexos": {
                "encontrados": len(scan.attachments),
                "criados": len(att_out["criados"]),
                "atualizados": len(att_out["atualizados"]),
                "ignorados_iguais": len(att_out["ignorados_iguais"]),
                "conflitos": len(att_out["conflitos"]),
                "nao_importados": len(att_out["nao_importados"]),
                "bytes_a_importar" if not opts.apply else "bytes_importados": sum(a.size for a, _, _ in att_todo),
            },
            "mapeadas": {
                "notas": sum(1 for m in mapeadas if m["tipo"] == "nota"),
                "anexos": sum(1 for m in mapeadas if m["tipo"] == "anexo"),
            },
            "pastas_criadas" if opts.apply else "pastas_a_criar": len(folders_created),
            "links": {
                "wikilinks": links_total,
                "resolvidos": links_ok,
                "quebrados": len(broken),
                "quebrados_em_titulo_de_eixo": brk_eixo,
                "quebrados_demais": len(broken) - brk_eixo,
                "ambiguos": links_ambiguous,
            },
            "anexos_citados": {"resolvidos": att_refs_ok, "quebrados": len(broken_att)},
            "erros": len(errors),
        },
        "pastas": folders_created,
        "mapeadas": mapeadas,
        "sem_mapeamento": sem_mapeamento,
        "notas": notes_out,
        "anexos": att_out,
        "violacoes_do_contrato": violations,
        "links_quebrados": broken,
        "anexos_citados_quebrados": broken_att,
        "ignorados_nao_conhecimento": skipped_all,
        "erros": errors,
    }


async def _apply_attachment(
    conn: asyncpg.Connection, library_id: str, att: VaultAttachment, action: str, created: list[str]
) -> None:
    data = att.path.read_bytes()
    mime = att.mime or sniff_mime(att.path, att.name)[0]
    if len(data) != att.size or hashlib.sha256(data).hexdigest() != att.sha256:
        raise RuntimeError("o arquivo mudou durante a leitura")
    folder_id = await ensure_folder(conn, library_id, att.folder, created)
    origin = f"importacao:{att.rel}"
    if action == "criar":
        await conn.execute(
            "INSERT INTO biblo.attachments (library_id, folder_id, name, mime, size_bytes, sha256, content, origin)"
            " VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8)",
            library_id, folder_id, att.name, mime, len(data), att.sha256, data, origin,
        )  # fmt: skip
    else:
        await conn.execute(
            "UPDATE biblo.attachments SET mime = $4, size_bytes = $5, sha256 = $6, content = $7, origin = $8"
            " WHERE library_id = $1::uuid AND folder_id IS NOT DISTINCT FROM $2::uuid AND name = $3",
            library_id, folder_id, att.name, mime, len(data), att.sha256, data, origin,
        )  # fmt: skip


async def _apply_note(
    conn: asyncpg.Connection, library_id: str, n: VaultNote, action: str, row: asyncpg.Record | None, created: list[str]
) -> None:
    folder_id = await ensure_folder(conn, library_id, n.folder, created)
    if action == "criar":
        await notes_service.create_note(
            conn,
            {
                "library_id": library_id,
                "folder_id": folder_id,
                "slug": n.slug,
                "title": n.title,
                "area": n.area,
                "subarea": n.subarea,
                "frontmatter": n.frontmatter,
                "body": n.body,
                "save": {"type": "manual", "message": n.message or f"Importação do second-brain: {n.rel}"},
            },
            author=AUTHOR,
        )
        if n.archived:  # veio arquivada da origem (lixeira): sem revisão nova, o corpo não mudou
            await conn.execute(
                "UPDATE biblo.notes SET status = 'arquivada', archived_at = now() WHERE library_id = $1::uuid"
                " AND folder_id IS NOT DISTINCT FROM $2::uuid AND slug = $3",
                library_id, folder_id, n.slug,
            )  # fmt: skip
        return
    assert row is not None
    await lock_for_write(conn, row["id"], f'"{row["current_revision"]}"', allow_archived=True)
    await conn.execute(
        "UPDATE biblo.notes SET title = $2, area = $3, subarea = $4, frontmatter = $5::jsonb, body = $6 WHERE id = $1::uuid",
        row["id"], n.title, n.area, n.subarea, json.dumps(n.frontmatter), n.body,
    )  # fmt: skip
    await add_revision(
        conn, row["id"], kind="manual", author=AUTHOR, message=f"Importação do second-brain (vault mudou): {n.rel}"
    )


async def _write_derived(
    pool: asyncpg.Pool,
    library_id: str,
    plan: dict[str, tuple[VaultNote, NoteRefs, dict[str, tuple[str, tuple[str, str] | None]]]],
    errors: list[dict[str, str]],
) -> set[str]:
    """Reescreve tags, links e anexos das notas gravadas agora. Devolve as notas (rel) cuja escrita falhou."""
    failed: set[str] = set()
    async with pool.acquire() as conn:
        note_ids = {
            (r["folder"], r["slug"]): r["id"]
            for r in await conn.fetch(
                "SELECT n.id::text AS id, n.slug, coalesce(f.path, '') AS folder FROM biblo.notes n"
                " LEFT JOIN biblo.folders f ON f.id = n.folder_id WHERE n.library_id = $1::uuid",
                library_id,
            )
        }
        att_ids = {
            (f"{r['folder']}/{r['name']}" if r["folder"] else r["name"]): r["id"]
            for r in await conn.fetch(
                "SELECT a.id::text AS id, a.name, coalesce(f.path, '') AS folder FROM biblo.attachments a"
                " LEFT JOIN biblo.folders f ON f.id = a.folder_id WHERE a.library_id = $1::uuid",
                library_id,
            )
        }
    for rel, (n, refs, resolved) in plan.items():
        note_id = note_ids.get((n.folder, n.slug))
        if note_id is None:
            continue
        try:
            async with pool.acquire() as conn, conn.transaction():
                await conn.execute("DELETE FROM biblo.note_tags WHERE note_id = $1::uuid", note_id)
                for tag in n.tags:
                    tag_id = await conn.fetchval(
                        "INSERT INTO biblo.tags (name) VALUES ($1)"
                        " ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id",
                        tag,
                    )
                    await conn.execute(
                        "INSERT INTO biblo.note_tags VALUES ($1::uuid, $2) ON CONFLICT DO NOTHING", note_id, tag_id
                    )
                await conn.execute("DELETE FROM biblo.note_links WHERE source_note_id = $1::uuid", note_id)
                for key, (status, target) in resolved.items():
                    target_id = note_ids.get(target) if status == "ok" and target else None
                    await conn.execute(
                        "INSERT INTO biblo.note_links (source_note_id, target_key, target_note_id)"
                        " VALUES ($1::uuid, $2, $3::uuid)"
                        " ON CONFLICT DO NOTHING",
                        note_id, key, target_id,
                    )  # fmt: skip
                await conn.execute("DELETE FROM biblo.note_attachments WHERE note_id = $1::uuid", note_id)
                for att_rel in sorted(refs.attachments):
                    if att_id := att_ids.get(att_rel):
                        await conn.execute(
                            "INSERT INTO biblo.note_attachments VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING",
                            note_id,
                            att_id,
                        )
        except Exception as exc:
            errors.append(_err(rel, exc))
            failed.add(rel)
    return failed


async def _repair_links(
    pool: asyncpg.Pool,
    library_id: str,
    plan: dict[str, tuple[VaultNote, NoteRefs, dict[str, tuple[str, tuple[str, str] | None]]]],
    errors: list[dict[str, str]],
) -> set[str]:
    """Notas 'iguais' (não gravadas): não apaga nada, não toca em tags nem anexos. Só insere as chaves de link que
    faltam e preenche target_note_id onde está NULL e o alvo resolvido existe. Devolve as notas (rel) cuja correção falhou."""
    failed: set[str] = set()
    if not plan:
        return failed
    async with pool.acquire() as conn:
        note_ids = {
            (r["folder"], r["slug"]): r["id"]
            for r in await conn.fetch(
                "SELECT n.id::text AS id, n.slug, coalesce(f.path, '') AS folder FROM biblo.notes n"
                " LEFT JOIN biblo.folders f ON f.id = n.folder_id WHERE n.library_id = $1::uuid",
                library_id,
            )
        }
    for rel, (n, _refs, resolved) in plan.items():
        note_id = note_ids.get((n.folder, n.slug))
        if note_id is None:
            continue
        try:
            async with pool.acquire() as conn, conn.transaction():
                for key, (status, target) in resolved.items():
                    target_id = note_ids.get(target) if status == "ok" and target else None
                    await conn.execute(
                        "INSERT INTO biblo.note_links (source_note_id, target_key, target_note_id)"
                        " VALUES ($1::uuid, $2, $3::uuid) ON CONFLICT DO NOTHING",
                        note_id, key, target_id,
                    )  # fmt: skip
                    if target_id is not None:
                        await conn.execute(
                            "UPDATE biblo.note_links SET target_note_id = $3::uuid"
                            " WHERE source_note_id = $1::uuid AND target_key = $2 AND target_note_id IS NULL",
                            note_id, key, target_id,
                        )  # fmt: skip
        except Exception as exc:
            errors.append(_err(rel, exc))
            failed.add(rel)
    return failed
