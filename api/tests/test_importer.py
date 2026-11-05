"""Importador do second-brain (KB-T07): dry-run, apply, idempotência, conflito e relatório.

Usa um vault de FIXTURE mínimo (tests/fixtures/second_brain_min), copiado para tmp_path, e um Postgres descartável
(BIBLO_TEST_DB=1, ver test_notes_support). O vault real nunca é tocado.
"""

# ruff: noqa: E501  (asserts e SQL de teste ficam legíveis em linhas longas)

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
from test_importer_vault import FIXTURE, tree_hash
from test_notes_support import Env, env_fixture, needs_db, template_db_fixture  # noqa: F401, I001

from app.importer.runner import Options, run_import
from app.services import notes_service

pytestmark = needs_db

LIB = "kb-teste"
NOTE_IA = "2026-06-21_TEC_IA_CORE_prompts-imagem_v01"
NOTE_CTX = "2026-06-22_TEC_IA_SUPPORT_contexto-agentes_v01"
IA_DIR = "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"


@pytest.fixture(name="vault")
def vault_fixture(tmp_path: Path) -> Path:
    dest = tmp_path / "second-brain"
    shutil.copytree(FIXTURE, dest)
    return dest


async def counts(env: Env) -> dict[str, int]:
    out = {}
    for table in (
        "libraries",
        "folders",
        "notes",
        "note_revisions",
        "attachments",
        "note_links",
        "note_tags",
        "note_attachments",
    ):
        out[table] = int(await env.pool.fetchval(f"SELECT count(*) FROM biblo.{table}"))
    return out


async def apply(env: Env, vault: Path, **kw: Any) -> dict[str, Any]:
    return await run_import(env.pool, vault, LIB, Options(apply=True, **kw))


async def note_row(env: Env, slug: str) -> Any:
    return await env.pool.fetchrow(
        "SELECT n.* FROM biblo.notes n JOIN biblo.libraries l ON l.id = n.library_id WHERE l.slug = $1 AND n.slug = $2", LIB, slug
    )


async def test_dry_run_reports_and_writes_nothing(env: Env, vault: Path) -> None:
    before, tree = await counts(env), tree_hash(vault)
    rep = await run_import(env.pool, vault, LIB)
    assert rep["modo"] == "dry-run" and rep["biblioteca"]["existia"] is False
    assert await counts(env) == before and tree_hash(vault) == tree
    n, a = rep["resumo"]["notas"], rep["resumo"]["anexos"]
    assert (n["encontradas"], n["criadas"], n["nao_importadas"]) == (5, 5, 0)
    assert (a["encontrados"], a["criados"], a["nao_importados"]) == (4, 4, 0)
    assert rep["resumo"]["pastas_a_criar"] == len(rep["pastas"]) > 0
    json.dumps(rep)  # o relatório inteiro é JSON puro


async def test_apply_creates_folders_notes_attachments_and_links(env: Env, vault: Path) -> None:
    tree = tree_hash(vault)
    rep = await apply(env, vault)
    assert not rep["erros"] and rep["biblioteca"]["criada"] is True
    assert tree_hash(vault) == tree  # o vault segue idêntico

    paths = {
        r["path"]
        for r in await env.pool.fetch(
            "SELECT f.path FROM biblo.folders f JOIN biblo.libraries l ON l.id = f.library_id WHERE l.slug = $1", LIB
        )
    }
    assert {"knowledge", "knowledge/TEC_Tecnologia", f"{IA_DIR}", "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial"} <= paths
    assert not any("TEC_Tec/" in p or p.endswith("TEC_Tec") or "IA_Ia" in p for p in paths)  # sem pasta duplicada

    note = await note_row(env, NOTE_IA)
    assert note["area"] == "TEC" and note["subarea"] == "IA" and note["created_by"] == "importacao"
    assert json.loads(note["frontmatter"])["tipo"] == "permanente"
    assert "## 🧠 [[Estrutura de Prompt]]" in note["body"] and note["body"].startswith("\n> **Título:**")
    rev = await env.pool.fetchrow("SELECT number, author, kind, message FROM biblo.note_revisions WHERE note_id = $1", note["id"])
    assert (rev["number"], rev["author"], rev["kind"]) == (1, "importacao", "manual") and "second-brain" in rev["message"]
    assert note["current_revision"] == 1
    legacy = await note_row(env, "2026-08-05_TEC_IA_SUPPORT_legado_v01")  # veio de TEC_Tec/IA_Ia, mapeada
    assert legacy is not None and (legacy["area"], legacy["subarea"]) == ("TEC", "IA")
    assert await env.pool.fetchval("SELECT path FROM biblo.folders WHERE id = $1", legacy["folder_id"]) == IA_DIR

    atts = {r["name"]: r for r in await env.pool.fetch("SELECT * FROM biblo.attachments")}
    assert set(atts) == {"fonte-prompts.pdf", "diagrama.png", "anotacoes.md", "velho.txt"}
    assert atts["velho.txt"]["origin"] == "importacao:recursos/TEC_Tec/IA_Ia/velho.txt"  # a origem é o caminho real do vault
    pdf = atts["fonte-prompts.pdf"]
    assert (
        pdf["mime"] == "application/pdf"
        and pdf["origin"] == "importacao:recursos/TEC_Tecnologia/IA_Inteligencia-Artificial/fonte-prompts.pdf"
    )
    assert bytes(pdf["content"]).startswith(b"%PDF-") and pdf["size_bytes"] == len(pdf["content"])
    assert atts["diagrama.png"]["mime"] == "image/png" and atts["anotacoes.md"]["mime"] == "text/markdown"

    links = {
        r["target_key"]: r["target_note_id"]
        for r in await env.pool.fetch(
            "SELECT target_key, target_note_id FROM biblo.note_links WHERE source_note_id = $1", note["id"]
        )
    }
    assert links[NOTE_CTX.lower()] == (await note_row(env, NOTE_CTX))["id"]
    assert links["nota-que-nao-existe"] is None and links["estrutura de prompt"] is None
    assert "dentro-de-codigo" not in links
    tags = {
        r["name"]
        for r in await env.pool.fetch(
            "SELECT t.name FROM biblo.note_tags nt JOIN biblo.tags t ON t.id = nt.tag_id WHERE nt.note_id = $1", note["id"]
        )
    }
    assert tags == {"ia-generativa", "prompt-engineering", "direção-arte"}
    cited = {
        r["name"]
        for r in await env.pool.fetch(
            "SELECT a.name FROM biblo.note_attachments na JOIN biblo.attachments a ON a.id = na.attachment_id WHERE na.note_id = $1",
            note["id"],
        )
    }
    assert cited == {"fonte-prompts.pdf", "diagrama.png", "anotacoes.md"}
    # índice (MOC) importado e ligado à nota pelo slug
    moc = await note_row(env, "indice-TEC_Tecnologia")
    assert moc["area"] == "TEC" and moc["subarea"] is None


async def test_second_run_is_idempotent(env: Env, vault: Path) -> None:
    await apply(env, vault)
    before = await counts(env)
    rep = await apply(env, vault)
    assert await counts(env) == before  # nem notas, nem anexos, nem revisões novas
    n, a = rep["resumo"]["notas"], rep["resumo"]["anexos"]
    assert (n["criadas"], n["atualizadas"], n["ignoradas_iguais"], n["conflitos"]) == (0, 0, 5, 0)
    assert (a["criados"], a["atualizados"], a["ignorados_iguais"]) == (0, 0, 4)
    assert rep["biblioteca"]["existia"] is True and rep["pastas"] == []


async def test_changed_body_in_vault_updates_note_with_new_revision(env: Env, vault: Path) -> None:
    await apply(env, vault)
    path = vault / IA_DIR / f"{NOTE_CTX}.md"
    path.write_text(path.read_text(encoding="utf-8") + "\nParágrafo novo.\n", encoding="utf-8")
    rep = await apply(env, vault)
    assert rep["notas"]["atualizadas"] == [f"{IA_DIR}/{NOTE_CTX}.md"] and rep["resumo"]["notas"]["ignoradas_iguais"] == 4
    note = await note_row(env, NOTE_CTX)
    assert note["body"].endswith("Parágrafo novo.\n") and note["current_revision"] == 2
    revs = await env.pool.fetch("SELECT number, author FROM biblo.note_revisions WHERE note_id = $1 ORDER BY number", note["id"])
    assert [(r["number"], r["author"]) for r in revs] == [(1, "importacao"), (2, "importacao")]


async def test_note_edited_in_db_is_a_conflict_and_is_not_overwritten(env: Env, vault: Path) -> None:
    await apply(env, vault)
    note = await note_row(env, NOTE_CTX)
    async with env.pool.acquire() as conn, conn.transaction():
        await notes_service.update_note(conn, str(note["id"]), {"body": "edição humana no banco"}, '"1"')
    path = vault / IA_DIR / f"{NOTE_CTX}.md"
    path.write_text(path.read_text(encoding="utf-8") + "\nMudou no vault.\n", encoding="utf-8")

    rep = await apply(env, vault)
    assert [c["caminho"] for c in rep["notas"]["conflitos"]] == [f"{IA_DIR}/{NOTE_CTX}.md"] and rep["resumo"]["notas"][
        "conflitos"
    ] == 1
    assert (await note_row(env, NOTE_CTX))["body"] == "edição humana no banco"
    assert (await note_row(env, NOTE_CTX))["current_revision"] == 2

    # o vault volta ao que foi importado: nada a relatar, a edição do banco fica
    shutil.copy(FIXTURE / IA_DIR / f"{NOTE_CTX}.md", path)
    rep = await apply(env, vault)
    assert rep["resumo"]["notas"]["conflitos"] == 0 and rep["resumo"]["notas"]["ignoradas_total"] == 5
    assert (await note_row(env, NOTE_CTX))["body"] == "edição humana no banco"


async def test_broken_wikilinks_go_to_the_report(env: Env, vault: Path) -> None:
    rep = await apply(env, vault)
    broken = {(b["nota"].rsplit("/", 1)[-1], b["alvo"]): b for b in rep["links_quebrados"]}
    ia = f"{NOTE_IA}.md"
    assert broken[(ia, "nota-que-nao-existe")]["em_titulo_de_eixo"] is False
    assert broken[(ia, "estrutura de prompt")]["em_titulo_de_eixo"] is True  # título de eixo (## 🧠 [[...]])
    assert not any(b["alvo"] == "dentro-de-codigo" for b in rep["links_quebrados"])
    ln = rep["resumo"]["links"]
    assert ln["quebrados"] == 2 and ln["quebrados_em_titulo_de_eixo"] == 1 and ln["resolvidos"] >= 4
    assert rep["resumo"]["anexos_citados"]["quebrados"] == 0


LEGACY_NOTE = "knowledge/TEC_Tec/IA_Ia/2026-08-05_TEC_IA_SUPPORT_legado_v01.md"
LEGACY_ATT = "recursos/TEC_Tec/IA_Ia/velho.txt"
IA_REC = "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial"


def add(vault: Path, rel: str, text: str | bytes) -> None:
    p = vault / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(text if isinstance(text, bytes) else text.encode("utf-8"))


async def test_legacy_folders_are_mapped_and_listed_origin_to_destination(env: Env, vault: Path) -> None:
    rep = await run_import(env.pool, vault, LIB)
    assert rep["notas"]["nao_importadas"] == [] and rep["anexos"]["nao_importados"] == []
    assert not [v for v in rep["violacoes_do_contrato"] if v["codigo"] == "area_fora_da_taxonomia"]
    assert rep["mapeadas"] == [
        {
            "tipo": "nota",
            "origem": LEGACY_NOTE,
            "destino": f"{IA_DIR}/2026-08-05_TEC_IA_SUPPORT_legado_v01.md",
            "importavel": True,
        },
        {"tipo": "anexo", "origem": LEGACY_ATT, "destino": f"{IA_REC}/velho.txt", "importavel": True},
    ]
    assert rep["resumo"]["mapeadas"] == {"notas": 1, "anexos": 1} and rep["sem_mapeamento"] == []


async def test_mapped_import_is_idempotent_and_leaves_vault_and_content_intact(env: Env, vault: Path) -> None:
    tree = tree_hash(vault)
    await apply(env, vault)
    before = await counts(env)
    rep = await apply(env, vault)
    assert await counts(env) == before and tree_hash(vault) == tree
    assert rep["resumo"]["notas"]["ignoradas_iguais"] == 5 and rep["resumo"]["anexos"]["ignorados_iguais"] == 4
    legacy = await note_row(env, "2026-08-05_TEC_IA_SUPPORT_legado_v01")
    assert legacy["body"] == (vault / LEGACY_NOTE).read_text(encoding="utf-8")  # corpo intacto (sem frontmatter nesta nota)
    assert rep["resumo"]["mapeadas"] == {"notas": 1, "anexos": 1}  # segue relatado nas reexecuções


async def test_unmappable_legacy_folders_stay_out_and_are_listed(env: Env, vault: Path) -> None:
    add(vault, "knowledge/TEC_Tec/OUTRA_Outra/2026-01-01_TEC_OUT_CORE_x_v01.md", "# x\n")
    add(vault, "recursos/TEC_Tec/OUTRA_Outra/z.txt", "z")
    add(vault, "knowledge/SOC_Sociologia/2026-01-01_SOC_SOC_CORE_y_v01.md", "# y\n")
    rep = await run_import(env.pool, vault, LIB)
    assert {i["caminho"] for i in rep["notas"]["nao_importadas"]} == {
        "knowledge/TEC_Tec/OUTRA_Outra/2026-01-01_TEC_OUT_CORE_x_v01.md",
        "knowledge/SOC_Sociologia/2026-01-01_SOC_SOC_CORE_y_v01.md",
    }
    assert [i["caminho"] for i in rep["anexos"]["nao_importados"]] == ["recursos/TEC_Tec/OUTRA_Outra/z.txt"]
    assert {(i["pasta"], i["itens"]) for i in rep["sem_mapeamento"]} == {
        ("knowledge/TEC_Tec/OUTRA_Outra", 1),
        ("recursos/TEC_Tec/OUTRA_Outra", 1),
        ("knowledge/SOC_Sociologia", 1),
    }
    assert rep["resumo"]["notas"]["nao_importadas"] == 2
    # decisão humana: com a flag, entram onde estão no vault (nada inventado)
    rep = await apply(env, vault, include_nonconforming=True)
    assert not rep["erros"] and rep["resumo"]["notas"]["criadas"] == 7
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.folders WHERE path = 'knowledge/TEC_Tec/OUTRA_Outra'") == 1


async def test_collision_between_legacy_and_canonical_origin_is_a_conflict_never_an_overwrite(env: Env, vault: Path) -> None:
    slug = "2026-08-05_TEC_IA_SUPPORT_legado_v01"
    add(vault, f"{IA_DIR}/{slug}.md", "# outra nota com o mesmo nome\n")
    add(vault, f"{IA_REC}/velho.txt", "outro conteudo")
    rep = await apply(env, vault)
    assert {c["caminho"] for c in rep["notas"]["conflitos"]} == {LEGACY_NOTE, f"{IA_DIR}/{slug}.md"}
    assert all("mesmo destino" in c["motivo"] for c in rep["notas"]["conflitos"])
    assert {c["caminho"] for c in rep["anexos"]["conflitos"]} == {LEGACY_ATT, f"{IA_REC}/velho.txt"}
    assert await note_row(env, slug) is None
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.attachments WHERE name = 'velho.txt'") == 0
    assert rep["resumo"]["notas"]["conflitos"] == 2 and not rep["erros"]


async def test_attachment_imported_from_another_origin_is_not_overwritten_by_a_mapped_one(env: Env, vault: Path) -> None:
    await apply(env, vault)
    (vault / LEGACY_ATT).unlink()
    add(vault, f"{IA_REC}/velho.txt", "canonico")
    await apply(env, vault)  # o canônico toma o lugar do legado removido? Não: origem diferente → conflito
    row = await env.pool.fetchrow("SELECT origin, content FROM biblo.attachments WHERE name = 'velho.txt'")
    assert row["origin"] == f"importacao:{LEGACY_ATT}" and bytes(row["content"]) != b"canonico"


async def test_corrupted_slug_warns_and_imports_but_schema_violation_does_not(env: Env, vault: Path) -> None:
    bad = f"{IA_DIR}/2026-01-01_TEC_IA_CORE_acentuacao--perdida_v01.md"
    add(vault, bad, "# corrompido\n")
    add(vault, f"{IA_DIR}/ nome com espaco inicial.md", "# x\n")
    rep = await apply(env, vault)
    codes = {(v["caminho"], v["codigo"]): v["acao"] for v in rep["violacoes_do_contrato"]}
    assert codes[(bad, "slug_do_conceito_invalido")] == "importado"
    assert codes[(f"{IA_DIR}/ nome com espaco inicial.md", "slug_invalido")] == "NÃO importado"
    assert await note_row(env, "2026-01-01_TEC_IA_CORE_acentuacao--perdida_v01") is not None
    assert [i["caminho"] for i in rep["notas"]["nao_importadas"]] == [f"{IA_DIR}/ nome com espaco inicial.md"]


async def test_attachment_reference_by_legacy_path_resolves_to_the_mapped_attachment(env: Env, vault: Path) -> None:
    add(vault, f"{IA_DIR}/2026-01-01_TEC_IA_CORE_cita_v01.md", f"# cita\nveja {LEGACY_ATT} e [[velho.txt]]\n")
    rep = await apply(env, vault)
    assert rep["resumo"]["anexos_citados"]["quebrados"] == 0
    cited = await env.pool.fetch(
        "SELECT a.name FROM biblo.note_attachments na JOIN biblo.attachments a ON a.id = na.attachment_id"
        " JOIN biblo.notes n ON n.id = na.note_id WHERE n.slug = '2026-01-01_TEC_IA_CORE_cita_v01'"
    )
    assert [r["name"] for r in cited] == ["velho.txt"]


async def test_mapping_table_matches_the_seeded_taxonomy(env: Env) -> None:
    from app.importer.mapping import AREA_FOLDER_MAP, SUBAREA_FOLDER_MAP
    from app.importer.runner import load_taxonomy

    async with env.pool.acquire() as conn:
        tax = await load_taxonomy(conn)
    for legacy, canon in AREA_FOLDER_MAP.items():
        assert canon in tax.areas and legacy not in tax.areas and tax.areas[canon][0] == legacy.split("_")[0]
    for (area, legacy), canon in SUBAREA_FOLDER_MAP.items():
        assert tax.areas[area][1][canon] == legacy.split("_")[0] and legacy not in tax.areas[area][1]


async def test_derived_data_is_rewritten_only_for_created_or_updated_notes(env: Env, vault: Path) -> None:
    await apply(env, vault)
    ctx, ia = await note_row(env, NOTE_CTX), await note_row(env, NOTE_IA)
    await env.pool.execute("DELETE FROM biblo.note_tags WHERE note_id = $1", ia["id"])  # nota 'igual': não deve ser refeita
    await env.pool.execute("DELETE FROM biblo.note_tags WHERE note_id = $1", ctx["id"])
    path = vault / IA_DIR / f"{NOTE_CTX}.md"
    path.write_text(path.read_text(encoding="utf-8") + "\nmais.\n", encoding="utf-8")  # só esta muda
    await apply(env, vault)
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_tags WHERE note_id = $1", ia["id"]) == 0
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_tags WHERE note_id = $1", ctx["id"]) > 0


def test_report_with_non_utf8_names_is_written_with_backslashreplace(tmp_path: Path) -> None:
    from app.importer.__main__ import write_report

    out = tmp_path / "r.json"
    write_report(out, {"erros": [], "caminho": "knowledge/caf" + b"\xe9".decode("utf-8", "surrogateescape") + ".md"})
    assert "caf\\udce9" in out.read_text(encoding="utf-8")


async def test_oversized_attachment_is_reported_and_does_not_stop_the_run(env: Env, vault: Path) -> None:
    big = vault / "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial/enorme.bin"
    with big.open("wb") as fh:
        fh.truncate(50 * 1024 * 1024 + 1)  # esparso: não ocupa disco
    rep = await apply(env, vault)
    assert not rep["erros"]
    assert [a["caminho"] for a in rep["anexos"]["nao_importados"] if a["caminho"].endswith("enorme.bin")] == [
        str(big.relative_to(vault))
    ]
    assert any(v["codigo"] == "anexo_grande_demais" and v["caminho"].endswith("enorme.bin") for v in rep["violacoes_do_contrato"])
    assert rep["resumo"]["anexos"]["criados"] == 4
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.attachments WHERE name = 'enorme.bin'") == 0
    rep = await apply(env, vault, include_nonconforming=True)  # nem a flag força o que o schema recusa
    assert rep["resumo"]["anexos"]["nao_importados"] == 1


async def test_one_failing_note_does_not_lose_the_batch(env: Env, vault: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    real = notes_service.create_note

    async def flaky(conn: Any, data: dict[str, Any], *, author: str = "humano") -> dict[str, Any]:
        if data["slug"] == NOTE_CTX:
            await real(conn, data, author=author)  # grava e falha depois: a transação da nota precisa desfazer
            raise RuntimeError("falha simulada")
        return await real(conn, data, author=author)

    monkeypatch.setattr(notes_service, "create_note", flaky)
    rep = await apply(env, vault)
    assert [e["caminho"] for e in rep["erros"]] == [f"{IA_DIR}/{NOTE_CTX}.md"] and "falha simulada" in rep["erros"][0]["erro"]
    assert await note_row(env, NOTE_CTX) is None and await note_row(env, NOTE_IA) is not None
    assert rep["resumo"]["notas"]["criadas"] == 4
    monkeypatch.undo()
    rep = await apply(env, vault)  # reexecutar completa o que faltou
    assert not rep["erros"] and await note_row(env, NOTE_CTX) is not None


async def test_attachment_changed_in_vault_is_updated_and_foreign_one_is_a_conflict(env: Env, vault: Path) -> None:
    await apply(env, vault)
    base = vault / "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial"
    (base / "anotacoes.md").write_text("# Anotações revisadas\n", encoding="utf-8")
    rep = await apply(env, vault)
    assert rep["resumo"]["anexos"]["atualizados"] == 1
    assert (
        bytes(await env.pool.fetchval("SELECT content FROM biblo.attachments WHERE name = 'anotacoes.md'"))
        == "# Anotações revisadas\n".encode()
    )
    await env.pool.execute("UPDATE biblo.attachments SET origin = 'upload' WHERE name = 'diagrama.png'")
    (base / "diagrama.png").write_bytes(b"\x89PNG\r\n\x1a\nOUTRO")
    rep = await apply(env, vault)
    assert [c["caminho"] for c in rep["anexos"]["conflitos"]] == [
        "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial/diagrama.png"
    ]


async def test_dry_run_connection_cannot_write(env: Env, vault: Path) -> None:
    """O CLI abre a sessão do dry-run como somente leitura: nem um bug do importador consegue gravar."""
    import asyncpg

    from app.config import settings

    dbname = await env.pool.fetchval("SELECT current_database()")
    ro = await asyncpg.create_pool(
        user=settings.DB_USER, password=settings.DB_PASSWORD, host=settings.DB_HOST, port=settings.DB_PORT, database=dbname,
        min_size=1, max_size=2, server_settings={"search_path": "public", "default_transaction_read_only": "on"},
    )  # fmt: skip
    try:
        before = await counts(env)
        rep = await run_import(ro, vault, LIB)
        assert rep["modo"] == "dry-run" and await counts(env) == before
        with pytest.raises(asyncpg.ReadOnlySQLTransactionError):
            await ro.execute("INSERT INTO biblo.libraries (slug, name) VALUES ('x', 'x')")
    finally:
        await ro.close()


async def test_equal_note_gets_its_link_resolved_when_the_target_appears_in_a_later_import(env: Env, vault: Path) -> None:
    src = "2026-09-01_TEC_IA_CORE_origem_v01"
    dst = "2026-09-01_TEC_IA_CORE_destino_v01"
    add(vault, f"{IA_DIR}/{src}.md", f"# origem\n\nver [[{dst}]]\n")
    rep = await apply(env, vault)
    assert not rep["erros"]
    a = await note_row(env, src)
    q = "SELECT target_note_id FROM biblo.note_links WHERE source_note_id = $1 AND target_key = $2"
    assert await env.pool.fetchval(q, a["id"], dst.lower()) is None
    add(vault, f"{IA_DIR}/{dst}.md", "# destino\n")
    rep = await apply(env, vault)
    assert not rep["erros"]
    b = await note_row(env, dst)
    assert await env.pool.fetchval(q, a["id"], dst.lower()) == b["id"]
    assert rep["resumo"]["notas"]["ignoradas_iguais"] >= 1


async def test_equal_note_repair_does_not_touch_tags_or_attachments_and_adds_missing_link_rows(env: Env, vault: Path) -> None:
    await apply(env, vault)
    ia = await note_row(env, NOTE_IA)
    await env.pool.execute("DELETE FROM biblo.note_tags WHERE note_id = $1", ia["id"])
    await env.pool.execute("DELETE FROM biblo.note_attachments WHERE note_id = $1", ia["id"])
    await env.pool.execute("DELETE FROM biblo.note_links WHERE source_note_id = $1", ia["id"])
    rep = await apply(env, vault)
    assert not rep["erros"]
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_tags WHERE note_id = $1", ia["id"]) == 0
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_attachments WHERE note_id = $1", ia["id"]) == 0
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_links WHERE source_note_id = $1", ia["id"]) > 0


async def test_failed_link_repair_is_not_reported_as_resolved(env: Env, vault: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    src = "2026-09-01_TEC_IA_CORE_origem_v01"
    dst = "2026-09-01_TEC_IA_CORE_destino_v01"
    add(vault, f"{IA_DIR}/{src}.md", f"# origem\n\nver [[{dst}]]\n")
    await apply(env, vault)
    add(vault, f"{IA_DIR}/{dst}.md", "# destino\n")
    import app.importer.runner as runner

    async def boom(pool: Any, library_id: str, plan: dict[str, Any], errors: list[dict[str, str]]) -> set[str]:
        errors.append({"caminho": "x", "erro": "falha simulada"})
        return set(plan)  # nenhuma nota reparada

    monkeypatch.setattr(runner, "_repair_links", boom)
    failed = (await apply(env, vault))["resumo"]["links"]["resolvidos"]
    monkeypatch.undo()
    a = await note_row(env, src)
    nulls = "SELECT count(*) FROM biblo.note_links WHERE source_note_id = $1 AND target_note_id IS NULL"
    assert await env.pool.fetchval(nulls, a["id"]) == 1
    healed = (await apply(env, vault))["resumo"]["links"]["resolvidos"]
    assert await env.pool.fetchval(nulls, a["id"]) == 0
    assert healed > failed


async def test_wikilink_written_with_the_legacy_folder_resolves_to_the_mapped_note(env: Env, vault: Path) -> None:
    src = "2026-09-01_TEC_IA_CORE_origem_v01"
    add(vault, f"{IA_DIR}/{src}.md", "# origem\n\nver [[TEC_Tec/IA_Ia/2026-08-05_TEC_IA_SUPPORT_legado_v01]]\n")
    rep = await apply(env, vault)
    assert not any(b["nota"].endswith(f"{src}.md") for b in rep["links_quebrados"])
    a = await note_row(env, src)
    tgt = await env.pool.fetchval("SELECT target_note_id FROM biblo.note_links WHERE source_note_id = $1", a["id"])
    assert tgt == (await note_row(env, "2026-08-05_TEC_IA_SUPPORT_legado_v01"))["id"]
