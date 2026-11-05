"""Leitura do vault e checagem do CONTRATO pelo importador (KB-T07). Sem banco: roda em qualquer ambiente."""

# ruff: noqa: E501  (asserts e SQL de teste ficam legíveis em linhas longas)

import hashlib
import os
import shutil
from pathlib import Path

from app.importer.__main__ import human_summary
from app.importer.mapping import AREA_FOLDER_MAP, SUBAREA_FOLDER_MAP, map_parts
from app.importer.vault import HARD, SOFT, Taxonomy, scan_vault, sniff_mime, split_frontmatter

IA_DEST = "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"
FIXTURE = Path(__file__).parent / "fixtures" / "second_brain_min"
TAXONOMY = Taxonomy({"TEC_Tecnologia": ("TEC", {"IA_Inteligencia-Artificial": "IA", "DEV_Desenvolvimento-Software": "DEV"})})


def tree_hash(root: Path) -> str:
    h = hashlib.sha256()
    for p in sorted(root.rglob("*")):
        h.update(p.relative_to(root).as_posix().encode())
        h.update(b"D" if p.is_dir() else p.read_bytes())
    return h.hexdigest()


def test_split_frontmatter_reads_contract_yaml_and_keeps_body_intact() -> None:
    text = '---\nid_criacao: 202606211000\ntipo: permanente\nfontes: ["a", "b"]\ntags:\n  - x\n  - y\n---\n\n> **Título:** T\ncorpo\n'
    fm, body = split_frontmatter(text)
    assert fm == {"id_criacao": "202606211000", "tipo": "permanente", "fontes": ["a", "b"], "tags": ["x", "y"]}
    assert body == "\n> **Título:** T\ncorpo\n"


def test_split_frontmatter_never_discards_text_it_cannot_parse() -> None:
    for text in ("sem frontmatter\n", "---\nlinha solta sem chave\n---\ncorpo", "---\nnunca fecha\n"):
        fm, body = split_frontmatter(text)
        assert fm is None and body == text


def test_scan_classifies_notes_attachments_and_ignored_files() -> None:
    scan = scan_vault(FIXTURE, TAXONOMY)
    notes = {n.slug: n for n in scan.notes}
    assert len(notes) == 5 and not scan.unreadable
    good = notes["2026-06-21_TEC_IA_CORE_prompts-imagem_v01"]
    assert (good.area, good.subarea, good.is_moc) == ("TEC", "IA", False)
    assert good.title == "Engenharia de Prompts para Imagens"
    assert good.tags == ["ia-generativa", "prompt-engineering", "direção-arte"]
    assert good.violations == []
    assert notes["indice-geral"].is_moc and notes["indice-geral"].violations == []
    legacy = notes["2026-08-05_TEC_IA_SUPPORT_legado_v01"]  # pasta legada: mapeada para a do CONTRATO, vault intacto
    assert legacy.rel == "knowledge/TEC_Tec/IA_Ia/2026-08-05_TEC_IA_SUPPORT_legado_v01.md"
    assert legacy.folder == IA_DEST and legacy.dest_rel == f"{IA_DEST}/2026-08-05_TEC_IA_SUPPORT_legado_v01.md" and legacy.mapped
    assert (legacy.area, legacy.subarea) == ("TEC", "IA")
    assert [v.code for v in legacy.violations if v.severity == HARD] == []
    assert {v.code for v in legacy.violations if v.severity == SOFT} == {"frontmatter_ausente", "cabecalho_incompleto"}
    # .obsidian/ e inbox/ nunca são lidos; .gitkeep é placeholder
    assert not any(".obsidian" in n.rel or "inbox" in n.rel for n in scan.notes)
    assert {s.rel for s in scan.skipped} == {
        "knowledge/TEC_Tecnologia/DEV_Desenvolvimento-Software/.gitkeep",
        "recursos/TEC_Tecnologia/.gitkeep",
    }
    assert len(scan.attachments) == 4
    velho = next(a for a in scan.attachments if a.name == "velho.txt")
    assert velho.rel == "recursos/TEC_Tec/IA_Ia/velho.txt" and velho.mapped and not velho.blocked
    assert velho.folder == "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial"
    assert velho.dest_rel == "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial/velho.txt"
    assert not any(a.blocked for a in scan.attachments)


def test_contract_warnings_do_not_block() -> None:
    scan = scan_vault(FIXTURE, TAXONOMY)
    note = next(n for n in scan.notes if n.slug == "2026-08-05_TEC_IA_SUPPORT_legado_v01")
    assert note.frontmatter == {} and note.body.startswith("> **Título:**")
    soft = scan_vault(FIXTURE, None)  # biblioteca sem CONTRATO: nenhuma violação, área e subárea nulas
    assert all(not n.violations and n.area is None for n in soft.notes)
    assert SOFT != HARD


def test_sniff_mime_trusts_content_over_extension(tmp_path: Path) -> None:
    (tmp_path / "a.pdf").write_bytes(b"%PDF-1.7\n")
    (tmp_path / "falso.pdf").write_bytes(b"isto nao e pdf")
    (tmp_path / "n.md").write_text("# oi\n")
    (tmp_path / "x.docx").write_bytes(b"PK\x03\x04resto")
    (tmp_path / "bin.dat").write_bytes(b"\xff\xfe\x00\x01\x80\x81" * 10)
    assert sniff_mime(tmp_path / "a.pdf", "a.pdf") == ("application/pdf", None)
    mime, warn = sniff_mime(tmp_path / "falso.pdf", "falso.pdf")
    assert mime == "application/octet-stream" and warn
    assert sniff_mime(tmp_path / "n.md", "n.md")[0] == "text/markdown"
    assert sniff_mime(tmp_path / "x.docx", "x.docx")[0].endswith("wordprocessingml.document")
    assert sniff_mime(tmp_path / "bin.dat", "bin.dat")[0] == "application/octet-stream"


def test_scan_never_writes_to_the_vault(tmp_path: Path) -> None:
    vault = tmp_path / "vault"
    shutil.copytree(FIXTURE, vault)
    before = tree_hash(vault)
    scan_vault(vault, TAXONOMY)
    assert tree_hash(vault) == before
    os.chmod(vault, 0o500)  # leitura e travessia bastam
    try:
        assert len(scan_vault(vault, TAXONOMY).notes) == 5
    finally:
        os.chmod(vault, 0o700)


def test_human_summary_names_the_mode() -> None:
    rep = {
        "modo": "dry-run", "vault": "/v", "biblioteca": {"slug": "second-brain"},
        "resumo": {
            "notas": {"encontradas": 1, "criadas": 1, "atualizadas": 0, "ignoradas_iguais": 0, "conflitos": 0, "nao_importadas": 0, "com_aviso_do_contrato": 0},
            "anexos": {"encontrados": 0, "criados": 0, "atualizados": 0, "ignorados_iguais": 0, "conflitos": 0, "nao_importados": 0},
            "links": {"wikilinks": 0, "resolvidos": 0, "quebrados": 0, "quebrados_em_titulo_de_eixo": 0, "quebrados_demais": 0, "ambiguos": 0},
            "anexos_citados": {"resolvidos": 0, "quebrados": 0}, "pastas_a_criar": 2, "erros": 0,
        },
        "notas": {"nao_importadas": [], "conflitos": []}, "anexos": {"conflitos": [], "nao_importados": []},
        "violacoes_do_contrato": [], "links_quebrados": [], "anexos_citados_quebrados": [], "erros": [],
    }  # fmt: skip
    assert "DRY-RUN" in human_summary(rep)


# ── Mapeamento das pastas legadas (decisão humana) ─────────────────────────────────────────────────────────

FULL = Taxonomy(
    {
        "TEC_Tecnologia": ("TEC", {"IA_Inteligencia-Artificial": "IA", "DADOS_Ciencia-Dados": "DADOS", "DEV_Desenvolvimento-Software": "DEV", "INF_Infraestrutura-Redes": "INF"}),
        "ADM_Administracao": ("ADM", {"ESTR_Planejamento-Estrategico": "ESTR", "FIN_Financas": "FIN", "GEST_Gestao-Lideranca": "GEST"}),
        "EXA_Ciencias-Exatas": ("EXA", {"EST_Estatistica": "EST"}),
    }
)  # fmt: skip


def test_mapping_table_pairs_share_codes_and_exist_in_the_taxonomy() -> None:
    for legacy, canon in AREA_FOLDER_MAP.items():
        assert legacy.split("_")[0] == canon.split("_")[0] and canon in FULL.areas
    for (area, legacy), canon in SUBAREA_FOLDER_MAP.items():
        assert legacy.split("_")[0] == canon.split("_")[0] and canon in FULL.areas[area][1]
    assert len(AREA_FOLDER_MAP) == 3 and len(SUBAREA_FOLDER_MAP) == 8


def test_map_parts_is_an_explicit_table_not_a_heuristic() -> None:
    assert map_parts(("TEC_Tec", "IA_Ia"), FULL) == ("TEC_Tecnologia", "IA_Inteligencia-Artificial")
    assert map_parts(("ADM_Adm", "FIN_Fin", "x"), FULL) == ("ADM_Administracao", "FIN_Financas", "x")
    assert map_parts(("EXA_Exa", "EST_Est"), FULL) == ("EXA_Ciencias-Exatas", "EST_Estatistica")
    assert map_parts(("TEC_Tec",), FULL) == ("TEC_Tecnologia",)
    assert map_parts(("TEC_Tecnologia", "IA_Ia"), FULL) == ("TEC_Tecnologia", "IA_Inteligencia-Artificial")
    assert map_parts(("TEC_Tecnologia", "IA_Inteligencia-Artificial"), FULL) == ("TEC_Tecnologia", "IA_Inteligencia-Artificial")
    # sem equivalente exato: nada é inventado, a pasta fica como está (e, portanto, fora da taxonomia)
    assert map_parts(("TEC_Tec", "OUTRA_Outra"), FULL) == ("TEC_Tec", "OUTRA_Outra")
    assert map_parts(("XYZ_Xyz", "A_A"), FULL) == ("XYZ_Xyz", "A_A")
    assert map_parts(("TEC_Tec", "SEG_Seg"), FULL) == ("TEC_Tec", "SEG_Seg")  # SEG existe no contrato, mas não está na tabela
    assert map_parts((), FULL) == ()


def test_scan_without_a_matching_taxonomy_target_leaves_the_legacy_folder_blocked(tmp_path: Path) -> None:
    vault = tmp_path / "v"
    (vault / "knowledge/TEC_Tec/OUTRA_Outra").mkdir(parents=True)
    (vault / "knowledge/TEC_Tec/OUTRA_Outra/2026-01-01_TEC_OUT_CORE_x_v01.md").write_text("# x\n", encoding="utf-8")
    (vault / "recursos").mkdir()
    scan = scan_vault(vault, FULL)
    n = scan.notes[0]
    assert not n.mapped and n.folder == "knowledge/TEC_Tec/OUTRA_Outra"
    assert [v.code for v in n.violations if v.severity == HARD] == ["area_fora_da_taxonomia"]


def test_mapping_keeps_frontmatter_and_body_intact(tmp_path: Path) -> None:
    vault = tmp_path / "v"
    d = vault / "knowledge/ADM_Adm/FIN_Fin"
    d.mkdir(parents=True)
    (vault / "recursos").mkdir()
    text = '---\nid_criacao: 1\ntipo: permanente\nfontes: ["recursos/ADM_Adm/FIN_Fin/a.pdf"]\ntags: [x]\n---\n\n> **Título:** T\nver recursos/ADM_Adm/FIN_Fin/a.pdf\n'
    (d / "2026-01-01_ADM_FIN_CORE_x_v01.md").write_text(text, encoding="utf-8")
    n = scan_vault(vault, FULL).notes[0]
    assert n.mapped and n.folder == "knowledge/ADM_Administracao/FIN_Financas" and (n.area, n.subarea) == ("ADM", "FIN")
    assert n.text == text and n.frontmatter["fontes"] == ["recursos/ADM_Adm/FIN_Fin/a.pdf"]
    assert "recursos/ADM_Adm/FIN_Fin/a.pdf" in n.body or "recursos/ADM_Adm/FIN_Fin/a.pdf" in n.text


# ── Entradas hostis ────────────────────────────────────────────────────────────────────────────────────────


def _vault_with(tmp_path: Path, files: dict[str, bytes]) -> Path:
    vault = tmp_path / "v"
    (vault / "recursos").mkdir(parents=True)
    for rel, data in files.items():
        p = vault / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    return vault


def test_hostile_frontmatter_goes_to_unreadable_and_does_not_abort_the_batch(tmp_path: Path) -> None:
    base = "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"
    ok = b"---\nid_criacao: 1\ntipo: permanente\nfontes: []\ntags: [a]\n---\ncorpo\n"
    vault = _vault_with(
        tmp_path,
        {
            f"{base}/2026-01-01_TEC_IA_CORE_ok_v01.md": ok,
            f"{base}/2026-01-01_TEC_IA_CORE_aninhado_v01.md": b"---\ntags: " + b"[" * 100_000 + b"\n---\ncorpo\n",
            f"{base}/2026-01-01_TEC_IA_CORE_digitos_v01.md": b"---\ntags: [" + b"1" * 5000 + b"]\n---\ncorpo\n",
        },
    )
    scan = scan_vault(vault, TAXONOMY)
    assert [n.slug for n in scan.notes] == ["2026-01-01_TEC_IA_CORE_ok_v01"]
    assert sorted(u.rel.rsplit("_", 2)[-2] for u in scan.unreadable) == ["aninhado", "digitos"]
    assert all("frontmatter" in u.reason for u in scan.unreadable)


def test_non_utf8_file_name_is_an_invalid_name_not_a_crash(tmp_path: Path) -> None:
    vault = _vault_with(tmp_path, {})
    d = vault / "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"
    d.mkdir(parents=True)
    (d / os.fsdecode(b"2026-01-01_TEC_IA_CORE_caf\xe9_v01.md")).write_text("# x\n", encoding="utf-8")
    (vault / "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial").mkdir(parents=True)
    (vault / "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial" / os.fsdecode(b"a\xffb.txt")).write_text("x", encoding="utf-8")
    scan = scan_vault(vault, TAXONOMY)
    assert [v.code for v in scan.notes[0].violations if v.severity == HARD] == ["slug_invalido"]
    assert [v.code for v in scan.attachments[0].violations] == ["nome_de_anexo_invalido"]


def test_unparsed_frontmatter_is_reported_as_such_not_as_absent(tmp_path: Path) -> None:
    base = "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"
    vault = _vault_with(
        tmp_path,
        {
            f"{base}/2026-01-01_TEC_IA_CORE_a_v01.md": b"---\nlinha solta sem chave\n---\ncorpo\n",
            f"{base}/2026-01-01_TEC_IA_CORE_b_v01.md": b"corpo sem frontmatter\n",
        },
    )
    codes = {n.slug[-5:]: {v.code for v in n.violations} for n in scan_vault(vault, TAXONOMY).notes}
    assert "frontmatter_nao_interpretado" in codes["a_v01"] and "frontmatter_ausente" not in codes["a_v01"]
    assert "frontmatter_ausente" in codes["b_v01"] and "frontmatter_nao_interpretado" not in codes["b_v01"]


def test_symlink_and_hidden_dirs_are_listed_as_skipped_and_symlinked_roots_are_refused(tmp_path: Path) -> None:
    outside = tmp_path / "fora"
    outside.mkdir()
    (outside / "x.md").write_text("# x\n", encoding="utf-8")
    vault = _vault_with(tmp_path, {"knowledge/TEC_Tecnologia/.oculta/y.md": b"# y\n"})
    os.symlink(outside, vault / "knowledge/TEC_Tecnologia/link")
    scan = scan_vault(vault, TAXONOMY)
    reasons = {s.rel: s.reason for s in scan.skipped}
    assert "link simbólico" in reasons["knowledge/TEC_Tecnologia/link"]
    assert "oculto" in reasons["knowledge/TEC_Tecnologia/.oculta"]
    assert not scan.notes

    vault2 = tmp_path / "v2"
    vault2.mkdir()
    os.symlink(outside, vault2 / "knowledge")
    os.symlink(outside, vault2 / "recursos")
    scan2 = scan_vault(vault2, TAXONOMY)
    assert not scan2.notes and not scan2.attachments
    assert {s.rel for s in scan2.skipped} == {"knowledge", "recursos"} and all("recusad" in s.reason for s in scan2.skipped)


# ── Terceira passada: valores que o Postgres recusaria, texto da violação ──────────────────────────────────


def test_frontmatter_values_postgres_would_refuse_go_to_unreadable(tmp_path: Path) -> None:
    base = "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"
    ok = b"---\nid_criacao: 1\ntipo: permanente\nfontes: []\ntags: [a]\n---\ncorpo\n"
    vault = _vault_with(
        tmp_path,
        {
            f"{base}/2026-01-01_TEC_IA_CORE_ok_v01.md": ok,
            f"{base}/2026-01-01_TEC_IA_CORE_nan_v01.md": b"---\ntags: [NaN]\n---\ncorpo\n",
            f"{base}/2026-01-01_TEC_IA_CORE_inf_v01.md": b"---\ntags: [Infinity]\n---\ncorpo\n",
            f"{base}/2026-01-01_TEC_IA_CORE_nul_v01.md": b'---\ntitle: "a\\u0000b"\n---\ncorpo\n',
            f"{base}/2026-01-01_TEC_IA_CORE_nul2_v01.md": b'---\ntags: ["a\\u0000b"]\n---\ncorpo\n',
        },
    )
    scan = scan_vault(vault, TAXONOMY)
    assert [n.slug for n in scan.notes] == ["2026-01-01_TEC_IA_CORE_ok_v01"]
    assert len(scan.unreadable) == 4 and all("frontmatter" in u.reason for u in scan.unreadable)


def test_unknown_subarea_under_a_mapped_area_points_at_the_subarea_not_the_area(tmp_path: Path) -> None:
    d = tmp_path / "v" / "knowledge/TEC_Tec/XXX_Foo"
    d.mkdir(parents=True)
    (tmp_path / "v" / "recursos").mkdir()
    (d / "2026-01-01_TEC_XXX_CORE_x_v01.md").write_text("# x\n", encoding="utf-8")
    n = scan_vault(tmp_path / "v", FULL).notes[0]
    msgs = [v.message for v in n.violations if v.severity == HARD]
    assert len(msgs) == 1 and "XXX_Foo" in msgs[0] and "TEC_Tecnologia" in msgs[0]
    assert "não é uma área" not in msgs[0]
