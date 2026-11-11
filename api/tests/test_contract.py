"""KB-T04: validação do CONTRATO na escrita, taxonomia e rename com wikilinks."""

from test_notes_support import JSON, TOKEN, Env, env_fixture, if_match, invariants, needs_db, template_db_fixture  # noqa: F401

pytestmark = needs_db

FM = {"id_criacao": "202611010900", "tipo": "permanente", "fontes": [], "tags": []}
SLUG = "2026-11-01_TEC_IA_CORE_atencao_v01"


async def _create(env: Env, **over: object):  # type: ignore[no-untyped-def]
    payload = {
        "library_id": env.second_brain,
        "folder_id": None,
        "slug": SLUG,
        "title": "Atenção",
        "area": "TEC",
        "subarea": "IA",
        "frontmatter": FM,
        "body": "",
    }
    payload.update(over)
    return await env.client.post("/api/v1/notes", json=payload, headers=JSON)


async def test_taxonomy_lists_areas_with_subareas(env: Env) -> None:
    res = await env.client.get("/api/v1/taxonomy", headers=TOKEN)
    assert res.status_code == 200
    areas = {a["code"]: a for a in res.json()["areas"]}
    assert "IA" in [s["code"] for s in areas["TEC"]["subareas"]]
    assert (await env.client.get("/api/v1/taxonomy")).status_code == 401


async def test_valid_contract_note_is_created(env: Env) -> None:
    assert (await _create(env)).status_code == 201


async def test_contract_violations_are_422_in_portuguese(env: Env) -> None:
    async def locs(**over: object) -> list[list[str]]:
        res = await _create(env, **over)
        assert res.status_code == 422, res.text
        assert all(isinstance(e["msg"], str) and e["msg"] for e in res.json()["detail"])
        return [e["loc"] for e in res.json()["detail"]]

    assert ["body", "area"] in await locs(area="XXX", subarea=None)
    assert ["body", "subarea"] in await locs(subarea="MAT")
    assert ["body", "slug"] in await locs(slug="atencao")
    assert ["body", "slug"] in await locs(slug="2026-11-01_TEC_MAT_CORE_atencao_v01")
    assert ["body", "frontmatter", "tags"] in await locs(frontmatter={"id_criacao": "1", "tipo": "moc", "fontes": []})
    assert ["body", "frontmatter", "tipo"] in await locs(frontmatter={**FM, "tipo": "outro"})
    assert ["body", "area"] in await locs(area=None, subarea=None)


async def test_other_libraries_do_not_validate_contract(env: Env) -> None:
    note = await env.create_note(slug="livre", frontmatter={})
    assert note["slug"] == "livre"


async def test_patch_validates_frontmatter_in_contract_library(env: Env) -> None:
    note = (await _create(env)).json()
    bad = await env.client.patch(f"/api/v1/notes/{note['id']}", json={"frontmatter": {"tipo": "moc"}}, headers=if_match(1))
    assert bad.status_code == 422 and ["body", "frontmatter", "id_criacao"] in [e["loc"] for e in bad.json()["detail"]]
    ok = await env.client.patch(f"/api/v1/notes/{note['id']}", json={"frontmatter": {**FM, "tipo": "moc"}}, headers=if_match(1))
    assert ok.status_code == 200


async def _revs(env: Env, note_id: str) -> list[tuple[int, str, str]]:
    rows = await env.pool.fetch(
        "SELECT number, kind, author FROM biblo.note_revisions WHERE note_id = $1 ORDER BY number", note_id
    )
    return [(r["number"], r["kind"], r["author"]) for r in rows]


async def test_rename_rewrites_wikilinks_of_active_notes_only(env: Env) -> None:
    target = await env.create_note(slug="alvo", title="Alvo")
    a = await env.create_note(slug="a", body="x [[alvo]] y [[alvo|apelido]] z [[alvo#Seção]] w [[outro]]")
    arch = await env.create_note(slug="arq", body="[[alvo]]")
    assert (await env.client.delete(f"/api/v1/notes/{arch['id']}", headers=if_match(1))).status_code == 200
    other_lib = str(await env.pool.fetchval("INSERT INTO biblo.libraries (slug, name) VALUES ('o', 'O') RETURNING id::text"))
    foreign = await env.create_note(library_id=other_lib, slug="f", body="[[alvo]]")

    before = await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions")
    dry = await env.client.post(
        f"/api/v1/notes/{target['id']}/rename", json={"slug": "novo", "dry_run": True}, headers=if_match(1)
    )
    assert dry.status_code == 200 and dry.json()["updated_links"] == 3
    assert [n["id"] for n in dry.json()["affected_notes"]] == [a["id"]]
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions") == before

    res = await env.client.post(f"/api/v1/notes/{target['id']}/rename", json={"slug": "novo"}, headers=if_match(1))
    assert res.status_code == 200 and res.json()["updated_links"] == 3
    body = await env.pool.fetchval("SELECT body FROM biblo.notes WHERE id = $1", a["id"])
    assert body == "x [[novo]] y [[novo|apelido]] z [[novo#Seção]] w [[outro]]"
    assert await env.pool.fetchval("SELECT body FROM biblo.notes WHERE id = $1", arch["id"]) == "[[alvo]]"
    assert await env.pool.fetchval("SELECT body FROM biblo.notes WHERE id = $1", foreign["id"]) == "[[alvo]]"
    assert await _revs(env, target["id"]) == [(1, "manual", "humano"), (2, "manual", "humano")]
    assert await _revs(env, a["id"]) == [(1, "manual", "humano"), (2, "manual", "sistema")]
    assert len(await _revs(env, arch["id"])) == 2  # criação + arquivar, nada novo
    await invariants(env.pool)


async def test_rename_preconditions_and_contract(env: Env) -> None:
    note = await env.create_note(slug="alvo")
    no_header = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "n"}, headers=JSON)
    assert no_header.status_code == 428
    old = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "n"}, headers=if_match(7))
    assert old.status_code == 409
    sb = (await _create(env)).json()
    bad = await env.client.post(f"/api/v1/notes/{sb['id']}/rename", json={"slug": "sem-padrao"}, headers=if_match(1))
    assert bad.status_code == 422 and bad.json()["detail"][0]["loc"] == ["body", "slug"]
    good = await env.client.post(
        f"/api/v1/notes/{sb['id']}/rename", json={"slug": "2026-11-01_TEC_IA_CORE_foco_v01"}, headers=if_match(1)
    )
    assert good.status_code == 200
    assert (await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(1))).status_code == 200
    arch = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "n"}, headers=if_match(2))
    assert arch.status_code == 409 and "arquivada" in arch.json()["detail"]["message"]
