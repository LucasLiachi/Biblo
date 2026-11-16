"""Importa a biblioteca legada `principal` para DENTRO da biblioteca `second-brain` (KB-T07-PRINCIPAL).

    docker compose run --rm -v ./bibliotecas/principal:/importar/principal:ro biblo_api \\
        python -m app.importer.principal --from /importar/principal --library second-brain [--apply] [--report arq.json]

Padrão DRY-RUN (sessão read-only). Só entram os arquivos da tabela explícita de `principal_map.py`; a validação do CONTRATO
fica ligada (nada é relaxado). Reaproveita `run_import`: idempotência por origem (`importacao:principal/<caminho>`), uma
transação por item, wikilinks e anexos resolvidos depois de tudo importado. A origem nunca é escrita; `.biblo/` não é lido.
"""

# ruff: noqa: E501  (linhas de relatório e dicionários de linha única ficam legíveis)

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any

import asyncpg

from app import db
from app.config import settings
from app.importer import principal_map as pm
from app.importer.__main__ import write_report
from app.importer.runner import Options, run_import
from app.importer.vault import (
    Skipped,
    Taxonomy,
    VaultAttachment,
    VaultNote,
    VaultScan,
    build_attachment,
    build_note,
)


@dataclass
class Plan:
    """Estado da montagem do plano (preenchido pela varredura; o relatório final o lê)."""

    notes: list[tuple[pm.NoteEntry, str, VaultNote | Skipped | None]] = field(default_factory=list)  # (entrada, slug, resultado)
    attachments: list[tuple[pm.AttachmentEntry, str, VaultAttachment | None]] = field(
        default_factory=list
    )  # (entrada, nome final, …)
    ausentes: list[str] = field(default_factory=list)
    fora_da_tabela: list[dict[str, str]] = field(default_factory=list)
    renomeados: list[dict[str, str]] = field(default_factory=list)
    avisos: list[dict[str, str]] = field(default_factory=list)
    mtimes: dict[str, str] = field(default_factory=dict)


def note_slug(e: pm.NoteEntry, taxonomy: Taxonomy | None) -> str:
    area_code = taxonomy.areas[e.area][0] if taxonomy and e.area in taxonomy.areas else e.area.split("_", 1)[0]
    sub_code = taxonomy.areas[e.area][1].get(e.sub) if taxonomy and e.area in taxonomy.areas else None
    sub_code = sub_code or e.sub.split("_", 1)[0]
    return f"{e.date}_{area_code}_{sub_code}_{e.importance}_{e.concept}_v{e.version:02d}"


def _origin(src: str) -> str:
    return f"{pm.LIBRARY_NAME}/{src}"


def _suffix(src: str) -> str:
    folder = src.rsplit("/", 1)[0] if "/" in src else "raiz"
    return re.sub(r"[^a-z0-9]+", "-", folder.lower()).strip("-") or "raiz"


def final_attachment_names(entries: tuple[pm.AttachmentEntry, ...]) -> dict[str, str]:
    """src → nome final. Nome repetido na mesma pasta de destino: TODOS os envolvidos ganham sufixo do caminho de origem."""
    groups: dict[tuple[str, str, str], list[pm.AttachmentEntry]] = {}
    for e in entries:
        groups.setdefault((e.area, e.sub, e.src.rsplit("/", 1)[-1]), []).append(e)
    out: dict[str, str] = {}
    for (_a, _s, name), members in groups.items():
        for e in members:
            if len(members) == 1:
                out[e.src] = name
            else:
                stem, dot, ext = name.rpartition(".")
                out[e.src] = f"{stem}__{_suffix(e.src)}.{ext}" if dot else f"{name}__{_suffix(e.src)}"
    return out


def build_plan(
    root: Path,
    taxonomy: Taxonomy | None,
    notes: tuple[pm.NoteEntry, ...] = pm.NOTES,
    attachments: tuple[pm.AttachmentEntry, ...] = pm.ATTACHMENTS,
) -> tuple[VaultScan, Plan]:
    if taxonomy is None:
        raise SystemExit("A biblioteca de destino precisa ter a validação do CONTRATO ligada (decisão do humano): nada foi lido.")
    scan, plan = VaultScan(), Plan()
    names = final_attachment_names(attachments)
    for e in sorted(attachments, key=lambda x: x.src):
        path = root / e.src
        if not path.is_file() or path.is_symlink():
            plan.ausentes.append(e.src)
            plan.attachments.append((e, names[e.src], None))
            continue
        att = build_attachment(root, path, taxonomy, dest_parts=(e.area, e.sub), name=names[e.src])
        att.rel, att.mime = _origin(e.src), e.mime
        att.aliases = [e.src, e.src.rsplit("/", 1)[-1]] if names[e.src] != e.src.rsplit("/", 1)[-1] else [e.src]
        if names[e.src] != e.src.rsplit("/", 1)[-1]:
            plan.renomeados.append({"origem": e.src, "nome_original": e.src.rsplit("/", 1)[-1], "nome_final": names[e.src],
                                    "motivo": "nome repetido na pasta de destino; sufixo derivado do caminho de origem"})  # fmt: skip
        scan.attachments.append(att)
        plan.attachments.append((e, names[e.src], att))
    dest_of = {e.src: f"recursos/{e.area}/{e.sub}/{names[e.src]}" for e in attachments}
    for ne in sorted(notes, key=lambda x: x.src):
        slug = note_slug(ne, taxonomy)
        path = root / ne.src
        if not path.is_file() or path.is_symlink():
            plan.ausentes.append(ne.src)
            plan.notes.append((ne, slug, None))
            continue
        built = build_note(root, path, taxonomy, dest_parts=(ne.area, ne.sub), slug=slug)
        if isinstance(built, Skipped):
            scan.unreadable.append(Skipped(_origin(ne.src), built.reason))
            plan.notes.append((ne, slug, built))
            continue
        built.rel = _origin(ne.src)
        built.dest_rel = f"{built.folder}/{slug}.md"
        built.message = f"importacao:{built.rel}"
        built.archived = ne.archived
        built.aliases = list(ne.aliases)
        built.explicit_attachments = [dest_of[a] for a in ne.attach if a in dest_of]
        built.mapped = True
        scan.notes.append(built)
        plan.notes.append((ne, slug, built))
        mtime = date.fromtimestamp(path.stat().st_mtime).isoformat()
        plan.mtimes[ne.src] = mtime
        if mtime != ne.date:
            plan.avisos.append(
                {"origem": ne.src, "aviso": f"mtime do arquivo ({mtime}) difere da data da tabela ({ne.date}); vale a tabela"}
            )
    known = {e.src for e in notes} | {e.src for e in attachments}
    for dirpath, dirnames, filenames in os.walk(root):  # só NOMES; conteúdo de arquivo fora da tabela nunca é lido
        rel_dir = Path(dirpath).relative_to(root).as_posix()
        for d in sorted(dirnames):
            if d in pm.EXCLUDED_DIRS and rel_dir == ".":
                plan.fora_da_tabela.append({"caminho": d + "/", "motivo": pm.EXCLUDED_DIRS[d]})
        dirnames[:] = [d for d in sorted(dirnames) if not (rel_dir == "." and d in pm.EXCLUDED_DIRS)]
        for f in sorted(filenames):
            rel = f if rel_dir == "." else f"{rel_dir}/{f}"
            if rel not in known:
                plan.fora_da_tabela.append({"caminho": rel, "motivo": "não está na tabela de mapeamento: não importado"})
    return scan, plan


def build_mapping(plan: Plan, rep: dict[str, Any]) -> list[dict[str, Any]]:
    """Uma linha por arquivo de origem: destino, status, importância e o que o importador fez (ou fará)."""
    action: dict[str, str] = {}
    note_rep, att_rep = rep["notas"], rep["anexos"]
    for key, label in (("criadas", "criar"), ("atualizadas", "atualizar")):
        for rel in note_rep[key]:
            action[rel] = label
        for rel in att_rep["criados" if key == "criadas" else "atualizados"]:
            action[rel] = label
    for item in note_rep["ignoradas"]:
        action[item["caminho"]] = f"ignorar ({item['motivo']})"
    for rel in att_rep["ignorados_iguais"]:
        action[rel] = "ignorar (igual)"
    for item in (*note_rep["conflitos"], *att_rep["conflitos"]):
        action[item["caminho"]] = f"CONFLITO: {item['motivo']}"
    for item in (*note_rep["nao_importadas"], *att_rep["nao_importados"]):
        action[item["caminho"]] = f"NÃO importado: {item['motivo']}"
    warn: dict[str, list[str]] = {}
    for v in rep["violacoes_do_contrato"]:
        warn.setdefault(v["caminho"], []).append(f"{v['severidade']}/{v['codigo']}")
    rows: list[dict[str, Any]] = []
    for ne, slug, built in plan.notes:
        origin = _origin(ne.src)
        rows.append({
            "tipo": "nota", "origem": ne.src, "pasta": f"knowledge/{ne.area}/{ne.sub}", "slug": slug,
            "titulo": built.title if isinstance(built, VaultNote) else None,
            "status": "arquivada" if ne.archived else "ativa", "importancia": ne.importance,
            "origin": f"importacao:{origin}", "ligada_a": [f"recursos/{a.area}/{a.sub}/{n}" for a, n, _ in plan.attachments if a.src in ne.attach],
            "acao": "AUSENTE na origem" if built is None else action.get(origin, "NÃO importado: ilegível" if isinstance(built, Skipped) else "?"),
            "avisos_do_contrato": warn.get(origin, []), "justificativa": ne.why,
        })  # fmt: skip
    for ae, name, att in plan.attachments:
        origin = _origin(ae.src)
        rows.append({
            "tipo": "anexo", "origem": ae.src, "pasta": f"recursos/{ae.area}/{ae.sub}", "nome": name,
            "status": "anexo (veio da lixeira; o schema não tem status de anexo)" if ae.archived else "anexo",
            "importancia": None, "mime": ae.mime, "tamanho_bytes": att.size if att else None, "sha256": att.sha256 if att else None,
            "origin": f"importacao:{origin}",
            "ligado_a": [slug for ne, slug, _ in plan.notes if ae.src in ne.attach],
            "acao": "AUSENTE na origem" if att is None else action.get(origin, "?"),
            "avisos_do_contrato": warn.get(origin, []), "justificativa": ae.why,
        })  # fmt: skip
    return rows


async def run_principal(
    pool: asyncpg.Pool,
    root: Path,
    library_slug: str,
    opts: Options | None = None,
    *,
    notes: tuple[pm.NoteEntry, ...] = pm.NOTES,
    attachments: tuple[pm.AttachmentEntry, ...] = pm.ATTACHMENTS,
) -> dict[str, Any]:
    plans: list[Plan] = []

    def scan_fn(r: Path, taxonomy: Taxonomy | None) -> VaultScan:
        scan, plan = build_plan(r, taxonomy, notes, attachments)
        plans.append(plan)
        return scan

    rep = await run_import(pool, root, library_slug, opts, scan_fn=scan_fn)
    plan = plans[0]
    rep["origem"] = pm.LIBRARY_NAME
    rep["mapeamento"] = build_mapping(plan, rep)
    rep["ausentes_na_origem"] = plan.ausentes
    rep["arquivos_fora_da_tabela"] = plan.fora_da_tabela
    rep["anexos_renomeados"] = plan.renomeados
    rep["avisos_da_tabela"] = plan.avisos
    return rep


def human_summary(rep: dict[str, Any]) -> str:
    r = rep["resumo"]
    n, a, ln = r["notas"], r["anexos"], r["links"]
    verb = "gravadas" if rep["modo"] == "apply" else "a criar"
    lines = [
        f"== Importação principal → {rep['biblioteca']['slug']} ({rep['modo'].upper()}) ==",
        f"origem: {rep['vault']}",
        f"NOTAS  encontradas {n['encontradas']} · {verb} {n['criadas']} · iguais {n['ignoradas_iguais']} · conflitos {n['conflitos']}"
        f" · NÃO importadas {n['nao_importadas']}",
        f"ANEXOS encontrados {a['encontrados']} · {verb} {a['criados']} · iguais {a['ignorados_iguais']} · conflitos {a['conflitos']}"
        f" · NÃO importados {a['nao_importados']}",
        f"LINKS  {ln['wikilinks']} · resolvidos {ln['resolvidos']} · quebrados {ln['quebrados']}  |  anexos citados"
        f" resolvidos {r['anexos_citados']['resolvidos']} · quebrados {r['anexos_citados']['quebrados']}",
        f"ERROS  {r['erros']}",
        "",
        "MAPEAMENTO (origem → destino):",
    ]
    for m in rep["mapeamento"]:
        dest = f"{m['pasta']}/{m['slug'] if m['tipo'] == 'nota' else m['nome']}"
        extra = f" [{m['status']}, {m['importancia']}]" if m["tipo"] == "nota" else f" [{m['mime']}]"
        lines.append(f"  - ({m['tipo']}) {m['origem']} → {dest}{extra} :: {m['acao']}")
    for key, title in (("ausentes_na_origem", "Ausentes na origem"), ("arquivos_fora_da_tabela", "Fora da tabela"),
                       ("anexos_renomeados", "Anexos renomeados"), ("avisos_da_tabela", "Avisos da tabela"), ("erros", "Erros")):  # fmt: skip
        if rep[key]:
            lines += ["", f"{title} ({len(rep[key])}):", *(f"  - {json.dumps(i, ensure_ascii=False)}" for i in rep[key])]
    return "\n".join(lines)


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python -m app.importer.principal", description="Importa a biblioteca legada `principal`.")
    p.add_argument("--from", dest="source", required=True, type=Path, help="pasta da biblioteca legada (montada somente leitura)")
    p.add_argument("--library", required=True, help="slug da biblioteca de destino (ex.: second-brain)")
    p.add_argument("--apply", action="store_true", help="grava no banco (o padrão é DRY-RUN: só relatório)")
    p.add_argument("--report", type=Path, help="grava o relatório JSON neste arquivo")
    p.add_argument("--json", action="store_true", help="imprime o relatório JSON completo em vez do resumo")
    return p.parse_args(argv)


async def main_async(args: argparse.Namespace) -> dict[str, Any]:
    server_settings = dict(db.SERVER_SETTINGS)
    if not args.apply:
        server_settings["default_transaction_read_only"] = "on"
    pool = await asyncpg.create_pool(
        user=settings.DB_USER, password=settings.DB_PASSWORD, database=settings.DB_NAME, host=settings.DB_HOST,
        port=settings.DB_PORT, min_size=1, max_size=2, server_settings=server_settings,
    )  # fmt: skip
    try:
        return await run_principal(pool, args.source, args.library, Options(apply=args.apply))
    finally:
        await pool.close()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    rep = asyncio.run(main_async(args))
    if args.report:
        write_report(args.report, rep)
    print(json.dumps(rep, ensure_ascii=False, indent=2) if args.json else human_summary(rep))
    return 1 if rep["erros"] else 0


if __name__ == "__main__":
    sys.exit(main())
