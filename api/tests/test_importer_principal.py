"""Importador da biblioteca legada `principal` (KB-T07-PRINCIPAL): tabela, plano (sem banco) e importação (Postgres descartável).

Usa uma biblioteca FIXTURE pequena gerada em tmp_path (nunca os arquivos reais de bibliotecas/).
"""

# ruff: noqa: E501  (asserts e SQL de teste ficam legíveis em linhas longas)

import json
import os
import re
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest
from test_importer_vault import TAXONOMY, tree_hash
from test_notes_support import Env, env_fixture, needs_db, template_db_fixture  # noqa: F401, I001

from app.importer import principal_map as pm
from app.importer.principal import build_plan, note_slug, parse_args, run_principal
from app.importer.runner import Options
from app.importer.vault import HARD, NOTE_NAME_RE, Taxonomy
from app.services.revisions import add_revision

TEC, DEV, FRR = pm.TEC, pm.DEV, pm.FRR
LIB = "second-brain"
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 60
SECRET = "SEGREDO-NAO-LER-123"

NOTES = (
    pm.NoteEntry(
        "notas/arq.md",
        TEC,
        DEV,
        "CORE",
        "arquitetura-x",
        "2026-10-12",
        "arquitetura",
        aliases=("arq",),
        attach=("diagramas/fluxo.excalidraw",),
    ),
    pm.NoteEntry("notas/guia.md", TEC, FRR, "SUPPORT", "guia-x", "2026-10-14", "guia", aliases=("guia",)),
    pm.NoteEntry("notas/copia.md", TEC, DEV, "TEMP", "arquitetura-x-copia", "2026-10-12", "duplicata"),
    pm.NoteEntry(".lixeira/velha.md", TEC, FRR, "TEMP", "velha", "2026-10-12", "lixeira", archived=True),
)
ATTS = (
    pm.AttachmentEntry("diagramas/fluxo.excalidraw", TEC, DEV, pm.JSON_MIME, "fluxo"),
    pm.AttachmentEntry("assets/img.jpg", TEC, FRR, "image/jpeg", "imagem"),
    pm.AttachmentEntry("a/dup.excalidraw", TEC, DEV, pm.JSON_MIME, "dup a"),
    pm.AttachmentEntry("b/dup.excalidraw", TEC, DEV, pm.JSON_MIME, "dup b"),
    pm.AttachmentEntry(".lixeira/quebrado.md.corrompido", TEC, FRR, "application/octet-stream", "corrompido", archived=True),
)
FILES: dict[str, bytes | str] = {
    "notas/arq.md": "# Arquitetura X\n\nVeja [[guia]] e `diagramas/fluxo.excalidraw`.\n",
    "notas/guia.md": "---\ntitle: Guia X\ntags: [inicio]\n---\n# Guia X\n\nVolte à [[arq]]. ![[fluxo.excalidraw]]\n",
    "notas/copia.md": "# Arquitetura X\n\nVeja [[guia]] e `diagramas/fluxo.excalidraw`.\n- [ ] edição concorrente\n",
    ".lixeira/velha.md": "# velha\n\nlixo\n",
    "diagramas/fluxo.excalidraw": '{"type": "excalidraw", "elements": []}',
    "assets/img.jpg": JPEG,
    "a/dup.excalidraw": '{"type": "excalidraw", "elements": [1]}',
    "b/dup.excalidraw": '{"type": "excalidraw", "elements": [2]}',
    ".lixeira/quebrado.md.corrompido": '{"type": "excalidraw"}',
    "extra.txt": "fora da tabela",
    ".biblo/settings.json": f'{{"api_key": "{SECRET}"}}',
}


def make_library(root: Path) -> Path:
    for rel, content in FILES.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content if isinstance(content, bytes) else content.encode())
    return root


@pytest.fixture(name="lib_dir")
def lib_dir_fixture(tmp_path: Path) -> Path:
    return make_library(tmp_path / "principal")


FULL_TAX = Taxonomy({TEC: ("TEC", {DEV: "DEV", FRR: "FRR"})})


# ── Tabela real (sem banco) ────────────────────────────────────────────────────────────────────────────────


def test_real_table_is_consistent() -> None:
    sql = (Path(__file__).parents[1] / "app/db/migrations/0002_conhecimento_no_banco.sql").read_text()
    folders = set(re.findall(r"'([A-Z]{2,5}_[A-Za-z-]+)'", sql))
    assert len(pm.NOTES) == 7 and len(pm.ATTACHMENTS) == 10  # 17 arquivos, nenhum a menos
    srcs = [e.src for e in (*pm.NOTES, *pm.ATTACHMENTS)]
    assert len(set(srcs)) == 17
    tax = Taxonomy({TEC: ("TEC", {DEV: "DEV", FRR: "FRR"})})
    dests = set()
    for e in pm.NOTES:
        assert {e.area, e.sub} <= folders
        slug = note_slug(e, tax)
        m = NOTE_NAME_RE.match(slug)
        assert m and len(m.group("concept")) <= 60 and re.fullmatch(r"[a-z0-9-]+", m.group("concept")), slug
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", e.date) and e.importance in ("CORE", "SUPPORT", "TEMP")
        assert e.archived == e.src.startswith(".lixeira/") and (not e.archived or e.importance == "TEMP")
        assert set(e.attach) <= {a.src for a in pm.ATTACHMENTS}
        assert (e.area, e.sub, slug) not in dests
        dests.add((e.area, e.sub, slug))
    names = set()
    for a in pm.ATTACHMENTS:
        assert {a.area, a.sub} <= folders and not a.src.startswith(".biblo")
        key = (a.area, a.sub, a.src.rsplit("/", 1)[-1])
        assert key not in names
        names.add(key)
    assert "bem-vindo.md.corrompido-com-json-de-diagrama" in {a.src.rsplit("/", 1)[-1] for a in pm.ATTACHMENTS}
    assert not any(e.src.endswith("corrompido-com-json-de-diagrama") for e in pm.NOTES)  # nunca nota


def test_cli_defaults_to_dry_run() -> None:
    args = parse_args(["--from", "/x", "--library", "second-brain"])
    assert args.apply is False and args.source == Path("/x")


# ── Plano (sem banco) ──────────────────────────────────────────────────────────────────────────────────────


def test_plan_builds_contract_slugs_archives_and_renames(lib_dir: Path) -> None:
    for rel in ("notas/arq.md", "notas/copia.md", ".lixeira/velha.md"):
        os.utime(lib_dir / rel, (1760284800, 1760284800))  # 2025-10-12: difere da tabela (2026) → só aviso
    guia_ts = datetime(2026, 10, 14, 12, 0).timestamp()  # meio-dia local: o mesmo dia em qualquer fuso
    os.utime(lib_dir / "notas/guia.md", (guia_ts, guia_ts))  # confere com a tabela: sem aviso
    scan, plan = build_plan(lib_dir, FULL_TAX, NOTES, ATTS)
    notes = {n.rel: n for n in scan.notes}
    arq = notes["principal/notas/arq.md"]
    assert arq.slug == "2026-10-12_TEC_DEV_CORE_arquitetura-x_v01" and arq.folder == f"knowledge/{TEC}/{DEV}"
    assert (arq.area, arq.subarea, arq.title) == ("TEC", "DEV", "Arquitetura X") and not arq.archived
    assert arq.body.startswith("# Arquitetura X") and arq.frontmatter == {}  # frontmatter não é inventado
    guia = notes["principal/notas/guia.md"]
    assert guia.frontmatter == {"title": "Guia X", "tags": ["inicio"]} and guia.tags == ["inicio"] and guia.title == "Guia X"
    velha = notes["principal/.lixeira/velha.md"]
    assert velha.archived and velha.slug == "2026-10-12_TEC_FRR_TEMP_velha_v01"
    assert not [v for n in scan.notes for v in n.violations if v.severity == HARD]  # validação ligada, nada bloqueante
    assert {v.code for v in arq.violations} == {
        "frontmatter_ausente",
        "cabecalho_incompleto",
    }  # avisos reais do CONTRATO, não relaxados
    atts = {a.rel: a for a in scan.attachments}
    assert (
        atts["principal/a/dup.excalidraw"].name == "dup__a.excalidraw"
        and atts["principal/b/dup.excalidraw"].name == "dup__b.excalidraw"
    )
    assert {r["origem"] for r in plan.renomeados} == {"a/dup.excalidraw", "b/dup.excalidraw"}
    assert (
        atts["principal/assets/img.jpg"].mime == "image/jpeg"
        and atts["principal/assets/img.jpg"].folder == f"recursos/{TEC}/{FRR}"
    )
    assert atts["principal/.lixeira/quebrado.md.corrompido"].mime == "application/octet-stream"
    assert arq.explicit_attachments == [f"recursos/{TEC}/{DEV}/fluxo.excalidraw"]
    assert {"extra.txt"} == {f["caminho"] for f in plan.fora_da_tabela if f["caminho"] != ".biblo/"}
    assert any(f["caminho"] == ".biblo/" for f in plan.fora_da_tabela) and not plan.ausentes
    assert {a["origem"] for a in plan.avisos} == {"notas/arq.md", "notas/copia.md", ".lixeira/velha.md"}


def test_plan_reports_missing_and_never_reads_biblo_settings(lib_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (lib_dir / "notas/guia.md").unlink()
    opened: list[str] = []
    real_read_bytes = Path.read_bytes

    def spy(self: Path) -> bytes:
        opened.append(str(self))
        return real_read_bytes(self)

    monkeypatch.setattr(Path, "read_bytes", spy)
    scan, plan = build_plan(lib_dir, FULL_TAX, NOTES, ATTS)
    assert plan.ausentes == ["notas/guia.md"] and len(scan.notes) == 3
    assert not any(".biblo" in p or "extra.txt" in p for p in opened)
    assert SECRET not in json.dumps(plan.fora_da_tabela)


def test_unknown_taxonomy_folder_is_blocked_not_relaxed(lib_dir: Path) -> None:
    bad = (pm.NoteEntry("notas/arq.md", "XXX_Nada", "YYY_Nada", "CORE", "x", "2026-10-12", "ruim"),)
    scan, _ = build_plan(lib_dir, TAXONOMY, bad, ())
    assert {v.code for v in scan.notes[0].violations} >= {"area_fora_da_taxonomia"}
    assert any(v.severity == HARD for v in scan.notes[0].violations)


# ── Importação no banco ────────────────────────────────────────────────────────────────────────────────────


async def counts(env: Env) -> dict[str, int]:
    return {
        t: int(await env.pool.fetchval(f"SELECT count(*) FROM biblo.{t}"))
        for t in ("folders", "notes", "note_revisions", "attachments", "note_links", "note_tags", "note_attachments")
    }


async def imp(env: Env, lib: Path, **kw: Any) -> dict[str, Any]:
    return await run_principal(env.pool, lib, LIB, Options(**kw), notes=NOTES, attachments=ATTS)


@needs_db
async def test_dry_run_writes_nothing_and_lists_every_file(env: Env, lib_dir: Path) -> None:
    before, tree = await counts(env), tree_hash(lib_dir)
    rep = await imp(env, lib_dir)
    assert rep["modo"] == "dry-run" and await counts(env) == before and tree_hash(lib_dir) == tree
    assert len(rep["mapeamento"]) == 9 and {m["origem"] for m in rep["mapeamento"]} == {e.src for e in (*NOTES, *ATTS)}
    assert all(m["acao"] == "criar" for m in rep["mapeamento"])
    row = next(m for m in rep["mapeamento"] if m["origem"] == ".lixeira/velha.md")
    assert (row["status"], row["importancia"], row["origin"]) == ("arquivada", "TEMP", "importacao:principal/.lixeira/velha.md")
    assert next(m for m in rep["mapeamento"] if m["origem"] == "notas/arq.md")["ligada_a"] == [
        f"recursos/{TEC}/{DEV}/fluxo.excalidraw"
    ]
    json.dumps(rep)


@needs_db
async def test_apply_imports_everything_inside_contract_folders(env: Env, lib_dir: Path) -> None:
    tree = tree_hash(lib_dir)
    rep = await imp(env, lib_dir, apply=True)
    assert not rep["erros"] and tree_hash(lib_dir) == tree
    assert rep["resumo"]["notas"]["criadas"] == 4 and rep["resumo"]["anexos"]["criados"] == 5
    lib = await env.pool.fetchrow("SELECT id::text AS id, contract_validation FROM biblo.libraries WHERE slug = $1", LIB)
    assert lib and lib["contract_validation"] is True  # validação segue ligada
    rows = {
        r["slug"]: r
        for r in await env.pool.fetch(
            "SELECT n.*, f.path FROM biblo.notes n JOIN biblo.folders f ON f.id = n.folder_id WHERE n.library_id = $1::uuid",
            lib["id"],
        )
    }
    arq = rows["2026-10-12_TEC_DEV_CORE_arquitetura-x_v01"]
    assert arq["path"] == f"knowledge/{TEC}/{DEV}" and (arq["area"], arq["subarea"], arq["status"]) == ("TEC", "DEV", "ativa")
    velha = rows["2026-10-12_TEC_FRR_TEMP_velha_v01"]
    assert velha["status"] == "arquivada" and velha["archived_at"] is not None
    assert rows["2026-10-12_TEC_DEV_TEMP_arquitetura-x-copia_v01"]["title"] == "Arquitetura X"  # duplicata mantida
    msg = await env.pool.fetchval("SELECT message FROM biblo.note_revisions WHERE note_id = $1::uuid", velha["id"])
    assert msg == "importacao:principal/.lixeira/velha.md"
    att = {
        r["name"]: r
        for r in await env.pool.fetch(
            "SELECT a.*, f.path FROM biblo.attachments a JOIN biblo.folders f ON f.id = a.folder_id WHERE a.library_id = $1::uuid",
            lib["id"],
        )
    }
    assert set(att) == {"fluxo.excalidraw", "img.jpg", "dup__a.excalidraw", "dup__b.excalidraw", "quebrado.md.corrompido"}
    assert (
        att["img.jpg"]["mime"] == "image/jpeg"
        and att["img.jpg"]["path"] == f"recursos/{TEC}/{FRR}"
        and att["img.jpg"]["size_bytes"] == len(JPEG)
    )
    assert (
        att["fluxo.excalidraw"]["mime"] == "application/json"
        and att["fluxo.excalidraw"]["origin"] == "importacao:principal/diagramas/fluxo.excalidraw"
    )
    assert att["quebrado.md.corrompido"]["mime"] == "application/octet-stream"
    assert att["dup__a.excalidraw"]["origin"] == "importacao:principal/a/dup.excalidraw"
    # anexo ligado à nota do tema + wikilinks (inclusive pelo nome antigo) resolvidos depois de tudo importado
    linked = await env.pool.fetch(
        "SELECT a.name FROM biblo.note_attachments na JOIN biblo.attachments a ON a.id = na.attachment_id WHERE na.note_id = $1::uuid",
        arq["id"],
    )
    assert [r["name"] for r in linked] == ["fluxo.excalidraw"]
    guia = rows["2026-10-14_TEC_FRR_SUPPORT_guia-x_v01"]
    guia_links = await env.pool.fetch(
        "SELECT target_key, target_note_id::text AS t FROM biblo.note_links WHERE source_note_id = $1::uuid", guia["id"]
    )
    assert {r["target_key"]: r["t"] for r in guia_links} == {"arq": str(arq["id"])}
    guia_att = await env.pool.fetch(
        "SELECT a.name FROM biblo.note_attachments na JOIN biblo.attachments a ON a.id = na.attachment_id WHERE na.note_id = $1::uuid",
        guia["id"],
    )
    assert [r["name"] for r in guia_att] == ["fluxo.excalidraw"]  # ![[fluxo.excalidraw]]
    assert (
        await env.pool.fetchval(
            "SELECT array_agg(t.name) FROM biblo.note_tags nt JOIN biblo.tags t ON t.id = nt.tag_id WHERE nt.note_id = $1::uuid",
            guia["id"],
        )
    ) == ["inicio"]
    arq_links = await env.pool.fetch(
        "SELECT target_note_id::text AS t FROM biblo.note_links WHERE source_note_id = $1::uuid", arq["id"]
    )
    assert [r["t"] for r in arq_links] == [str(guia["id"])]
    assert rep["resumo"]["links"]["quebrados"] == 0 and rep["resumo"]["anexos_citados"]["quebrados"] == 0


@needs_db
async def test_apply_is_idempotent_and_never_overwrites_db_edits(env: Env, lib_dir: Path) -> None:
    await imp(env, lib_dir, apply=True)
    after_first = await counts(env)
    rep = await imp(env, lib_dir, apply=True)
    assert await counts(env) == after_first and not rep["erros"]
    assert all(m["acao"].startswith("ignorar") for m in rep["mapeamento"])
    # edição no banco + origem inalterada → fica como está
    async with env.pool.acquire() as conn, conn.transaction():  # edição como a API faz: corpo + revisão nova do humano
        note_id = await conn.fetchval(
            "UPDATE biblo.notes SET body = 'editada no banco' WHERE slug LIKE '%guia-x_v01' RETURNING id::text"
        )
        await add_revision(conn, note_id, kind="manual", author="humano", message="edição")
    rep = await imp(env, lib_dir, apply=True)
    assert await env.pool.fetchval("SELECT body FROM biblo.notes WHERE slug LIKE '%guia-x_v01'") == "editada no banco"
    # edição no banco + origem mudou → conflito, nada sobrescrito
    (lib_dir / "notas/guia.md").write_text("# Guia X\n\nmudou na origem\n")
    rep = await imp(env, lib_dir, apply=True)
    assert await env.pool.fetchval("SELECT body FROM biblo.notes WHERE slug LIKE '%guia-x_v01'") == "editada no banco"
    row = next(m for m in rep["mapeamento"] if m["origem"] == "notas/guia.md")
    assert row["acao"].startswith("CONFLITO") and rep["resumo"]["notas"]["conflitos"] == 1


@needs_db
async def test_slug_collision_between_two_origins_is_reported_not_overwritten(env: Env, lib_dir: Path) -> None:
    twin = pm.NoteEntry("notas/copia.md", TEC, DEV, "CORE", "arquitetura-x", "2026-10-12", "mesmo slug da arq")
    rep = await run_principal(env.pool, lib_dir, LIB, Options(apply=True), notes=(NOTES[0], twin), attachments=())
    assert rep["resumo"]["notas"]["conflitos"] == 2 and rep["resumo"]["notas"]["criadas"] == 0
    assert all(m["acao"].startswith("CONFLITO") for m in rep["mapeamento"])
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.notes") == 0


@needs_db
async def test_library_without_contract_validation_is_refused(env: Env, lib_dir: Path) -> None:
    await env.pool.execute("UPDATE biblo.libraries SET contract_validation = false WHERE slug = $1", LIB)
    with pytest.raises(SystemExit):
        await imp(env, lib_dir)
