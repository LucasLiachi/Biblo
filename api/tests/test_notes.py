"""API v1 de notas (KB-T03): CRUD no banco, If-Match, arquivar, mover e renomear (CA1, CA3; § 9 B6).

Formas fixadas pelo ED-T01 (`web/src/api/v1/types.ts`): 409 `{detail: {message, current}}`, 428 sem If-Match,
422 no formato do FastAPI (`loc`), `GET /notes` → `{items, total}`.
"""

import asyncio
import hashlib

from test_notes_support import JSON, TOKEN, Env, env_fixture, if_match, invariants, needs_db, template_db_fixture  # noqa: F401

pytestmark = needs_db


async def test_create_writes_note_and_revision_one_in_the_database(env: Env) -> None:
    note = await env.create_note(slug="atencao", title="Atenção", body="corpo")
    assert note["current_revision"] == 1
    assert note["status"] == "ativa"
    assert note["content_hash"] == hashlib.sha256(b"corpo").hexdigest()
    assert note["folder_path"] == "" and note["folder_id"] is None
    assert note["created_by"] == note["updated_by"] == "humano"
    assert note["tags"] == []
    revs = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()
    assert [(r["number"], r["type"], r["author"]) for r in revs] == [(1, "manual", "humano")]
    assert await env.pool.fetchval("SELECT body FROM biblo.notes WHERE id = $1", note["id"]) == "corpo"
    await invariants(env.pool)


async def test_create_honors_save_option_for_revision_one(env: Env) -> None:
    note = await env.create_note(save={"type": "nomeada", "label": "primeira"})
    revs = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()
    assert [(r["type"], r["label"]) for r in revs] == [("nomeada", "primeira")]


async def test_get_note_returns_full_note_with_etag(env: Env) -> None:
    note = await env.create_note(frontmatter={"tipo": "moc", "fontes": ["x"]})
    res = await env.client.get(f"/api/v1/notes/{note['id']}", headers=TOKEN)
    assert res.status_code == 200
    assert res.headers["etag"] == '"1"'
    body = res.json()
    assert body["frontmatter"] == {"tipo": "moc", "fontes": ["x"]}
    assert body["body"] == "linha 1\nlinha 2"
    missing = await env.client.get("/api/v1/notes/00000000-0000-0000-0000-000000000000", headers=TOKEN)
    assert missing.status_code == 404


async def test_routes_require_session(env: Env) -> None:
    assert (await env.client.get("/api/v1/notes")).status_code == 401
    res = await env.client.post("/api/v1/notes", json={}, headers={"Content-Type": "application/json"})
    assert res.status_code == 401


async def test_list_returns_only_active_by_default_with_total(env: Env) -> None:
    a = await env.create_note(title="Alfa")
    b = await env.create_note(title="Beta")
    await env.create_note(title="Gama")
    arch = await env.client.delete(f"/api/v1/notes/{b['id']}", headers=if_match(1))
    assert arch.status_code == 200
    page = (await env.client.get("/api/v1/notes", params={"library_id": env.lib}, headers=TOKEN)).json()
    assert set(page) == {"items", "total"}
    assert page["total"] == 2
    assert [n["title"] for n in page["items"]] == ["Alfa", "Gama"]
    assert "body" not in page["items"][0]
    archived = (
        await env.client.get("/api/v1/notes", params={"library_id": env.lib, "status": "arquivada"}, headers=TOKEN)
    ).json()
    assert [n["id"] for n in archived["items"]] == [b["id"]]
    found = (await env.client.get("/api/v1/notes", params={"library_id": env.lib, "q": "alf"}, headers=TOKEN)).json()
    assert [n["id"] for n in found["items"]] == [a["id"]]
    paged = (await env.client.get("/api/v1/notes", params={"library_id": env.lib, "limit": 1, "offset": 1}, headers=TOKEN)).json()
    assert paged["total"] == 2 and [n["title"] for n in paged["items"]] == ["Gama"]


async def test_patch_creates_revision_and_updates_fields(env: Env) -> None:
    note = await env.create_note()
    res = await env.client.patch(
        f"/api/v1/notes/{note['id']}",
        json={"body": "novo", "title": "Novo título", "save": {"type": "manual", "message": "ajuste"}},
        headers=if_match(1),
    )
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["current_revision"] == 2 and out["body"] == "novo" and out["title"] == "Novo título"
    assert res.headers["etag"] == '"2"'
    rev = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()[-1]
    assert (rev["type"], rev["message"], rev["author"]) == ("manual", "ajuste", "humano")
    await invariants(env.pool)


async def test_patch_without_if_match_is_428(env: Env) -> None:
    note = await env.create_note()
    res = await env.client.patch(f"/api/v1/notes/{note['id']}", json={"body": "x", "save": {"type": "manual"}}, headers=JSON)
    assert res.status_code == 428
    for path, method, payload in (
        ("", "DELETE", None),
        ("/move", "POST", {"folder_id": None}),
        ("/rename", "POST", {"slug": "x"}),
        ("/unarchive", "POST", {}),
    ):
        res = await env.client.request(method, f"/api/v1/notes/{note['id']}{path}", json=payload, headers=JSON)
        assert res.status_code == 428, path


async def test_ca3_two_writes_with_same_if_match_second_gets_409_with_current(env: Env) -> None:
    note = await env.create_note()
    first = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"body": "A", "save": {"type": "manual"}}, headers=if_match(1)
    )
    assert first.status_code == 200
    second = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"body": "B", "save": {"type": "manual"}}, headers=if_match(1)
    )
    assert second.status_code == 409
    detail = second.json()["detail"]
    assert detail["message"]
    current = detail["current"]
    assert current["number"] == 2 and current["body"] == "A" and current["type"] == "manual"
    assert current["note_id"] == note["id"] and "frontmatter" in current
    assert await env.pool.fetchval("SELECT body FROM biblo.notes WHERE id = $1", note["id"]) == "A"


async def test_ca3_concurrent_writes_only_one_wins(env: Env) -> None:
    note = await env.create_note()

    async def write(body: str) -> int:
        res = await env.client.patch(
            f"/api/v1/notes/{note['id']}", json={"body": body, "save": {"type": "autosave"}}, headers=if_match(1)
        )
        return res.status_code

    codes = await asyncio.gather(*(write(f"v{i}") for i in range(4)))
    assert sorted(codes) == [200, 409, 409, 409]
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions WHERE note_id = $1", note["id"]) == 2
    await invariants(env.pool)


async def test_malformed_if_match_is_409(env: Env) -> None:
    note = await env.create_note()
    res = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"body": "x", "save": {"type": "manual"}}, headers={**JSON, "If-Match": "abc"}
    )
    assert res.status_code == 409
    weak = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"body": "x", "save": {"type": "manual"}}, headers={**JSON, "If-Match": 'W/"1"'}
    )
    assert weak.status_code == 200


async def test_archive_is_delete_and_blocks_writes(env: Env) -> None:
    note = await env.create_note()
    res = await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(1))
    assert res.status_code == 200
    out = res.json()
    assert out["status"] == "arquivada" and out["archived_at"] and out["current_revision"] == 2
    row = await env.pool.fetchrow("SELECT status, archived_at FROM biblo.notes WHERE id = $1", note["id"])
    assert row["status"] == "arquivada" and row["archived_at"] is not None
    rev = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()[-1]
    assert (rev["type"], rev["author"]) == ("manual", "humano")
    for method, path, payload in (
        ("PATCH", "", {"body": "x", "save": {"type": "manual"}}),
        ("POST", "/move", {"folder_id": None}),
        ("POST", "/rename", {"slug": "outro"}),
        ("DELETE", "", None),
    ):
        r = await env.client.request(method, f"/api/v1/notes/{note['id']}{path}", json=payload, headers=if_match(2))
        assert r.status_code == 409, (method, path)
        assert "arquivada" in r.json()["detail"]["message"]
        assert r.json()["detail"]["current"]["number"] == 2
    # leitura segue funcionando
    assert (await env.client.get(f"/api/v1/notes/{note['id']}", headers=TOKEN)).status_code == 200
    await invariants(env.pool)


async def test_unarchive_restores_active_status(env: Env) -> None:
    note = await env.create_note()
    active = await env.client.post(f"/api/v1/notes/{note['id']}/unarchive", json={}, headers=if_match(1))
    assert active.status_code == 409 and active.json()["detail"]["current"]["number"] == 1
    await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(1))
    res = await env.client.post(f"/api/v1/notes/{note['id']}/unarchive", json={}, headers=if_match(2))
    assert res.status_code == 200
    assert res.json()["status"] == "ativa" and res.json()["archived_at"] is None and res.json()["current_revision"] == 3
    await invariants(env.pool)


async def test_move_changes_folder_and_creates_manual_revision(env: Env) -> None:
    folder = await env.client.post(
        "/api/v1/folders", json={"library_id": env.lib, "parent_id": None, "name": "destino"}, headers=JSON
    )
    fid = folder.json()["id"]
    note = await env.create_note(body="mesmo corpo")
    res = await env.client.post(f"/api/v1/notes/{note['id']}/move", json={"folder_id": fid}, headers=if_match(1))
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["folder_id"] == fid and out["folder_path"] == "destino" and out["current_revision"] == 2
    assert out["body"] == "mesmo corpo"
    rev = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()[-1]
    assert rev["type"] == "manual"
    back = await env.client.post(f"/api/v1/notes/{note['id']}/move", json={"folder_id": None}, headers=if_match(2))
    assert back.json()["folder_id"] is None and back.json()["folder_path"] == ""


async def test_move_refuses_folder_of_other_library_and_duplicate_slug(env: Env) -> None:
    other = await env.folder_id("knowledge")
    note = await env.create_note(slug="dup")
    res = await env.client.post(f"/api/v1/notes/{note['id']}/move", json={"folder_id": other}, headers=if_match(1))
    assert res.status_code == 422
    assert res.json()["detail"][0]["loc"] == ["body", "folder_id"]
    folder = (
        await env.client.post("/api/v1/folders", json={"library_id": env.lib, "parent_id": None, "name": "f"}, headers=JSON)
    ).json()
    await env.create_note(slug="dup", folder_id=folder["id"])
    clash = await env.client.post(f"/api/v1/notes/{note['id']}/move", json={"folder_id": folder["id"]}, headers=if_match(1))
    assert clash.status_code == 409 and clash.json()["detail"]["current"] is None


async def test_rename_dry_run_does_not_write_and_counts_links(env: Env) -> None:
    target = await env.create_note(slug="alvo", title="Alvo")
    source = await env.create_note(slug="fonte", body="ver [[alvo]]")
    other_lib = str(
        await env.pool.fetchval("INSERT INTO biblo.libraries (slug, name) VALUES ('outra', 'Outra') RETURNING id::text")
    )
    foreign = await env.create_note(library_id=other_lib, slug="fora", body="[[alvo]]")
    archived = await env.create_note(slug="arquivada", body="[[alvo]]")
    assert (await env.client.delete(f"/api/v1/notes/{archived['id']}", headers=if_match(1))).status_code == 200
    # note_links é derivado (indexador, KB-T06); aqui o teste o preenche como o indexador faria.
    await env.pool.execute(
        "INSERT INTO biblo.note_links (source_note_id, target_key, target_note_id)"
        " VALUES ($1, 'alvo', $2), ($3, 'alvo', NULL), ($4, 'alvo', $2)",
        source["id"],
        target["id"],
        foreign["id"],
        archived["id"],
    )
    res = await env.client.post(
        f"/api/v1/notes/{target['id']}/rename",
        json={"slug": "alvo-novo", "title": "Alvo novo", "dry_run": True},
        headers=if_match(1),
    )
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["dry_run"] is True and out["updated_links"] == 1
    assert [n["id"] for n in out["affected_notes"]] == [source["id"]]
    assert out["note"]["slug"] == "alvo" and out["note"]["current_revision"] == 1
    assert await env.pool.fetchval("SELECT slug FROM biblo.notes WHERE id = $1", target["id"]) == "alvo"
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions WHERE note_id = $1", target["id"]) == 1


async def test_rename_changes_slug_and_title_with_manual_revision(env: Env) -> None:
    note = await env.create_note(slug="velho", title="Velho")
    res = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "novo", "title": "Novo"}, headers=if_match(1))
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["dry_run"] is False
    assert (out["note"]["slug"], out["note"]["title"], out["note"]["current_revision"]) == ("novo", "Novo", 2)
    assert set(out) == {"note", "updated_links", "affected_notes", "dry_run"}
    rev = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()[-1]
    assert (rev["type"], rev["author"]) == ("manual", "humano")
    keep_title = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "novissimo"}, headers=if_match(2))
    assert keep_title.json()["note"]["title"] == "Novo"
    await invariants(env.pool)


async def test_rename_to_existing_slug_is_409_and_bad_slug_is_422(env: Env) -> None:
    await env.create_note(slug="ocupado")
    note = await env.create_note(slug="livre")
    clash = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "ocupado"}, headers=if_match(1))
    assert clash.status_code == 409
    bad = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "a/b"}, headers=if_match(1))
    assert bad.status_code == 422 and bad.json()["detail"][0]["loc"] == ["body", "slug"]


async def test_create_validates_schema_with_fastapi_422(env: Env) -> None:
    async def errors(**fields: object) -> list[list[object]]:
        payload = {"library_id": env.lib, "folder_id": None, "slug": "ok", "title": "T", "frontmatter": {}, "body": ""}
        payload.update(fields)
        res = await env.client.post("/api/v1/notes", json=payload, headers=JSON)
        assert res.status_code == 422, res.text
        return [e["loc"] for e in res.json()["detail"]]

    assert ["body", "area"] in await errors(area="XYZ")
    assert ["body", "subarea"] in await errors(area="TEC", subarea="NADA")
    assert ["body", "subarea"] in await errors(area=None, subarea="IA")
    assert ["body", "slug"] in await errors(slug="a/b")
    assert ["body", "slug"] in await errors(slug="..")
    assert ["body", "slug"] in await errors(slug="  ")
    assert ["body", "title"] in await errors(title=" ")
    assert ["body", "frontmatter"] in await errors(frontmatter=[1])
    assert ["body", "folder_id"] in await errors(folder_id=await env.folder_id("knowledge"))
    assert ["body", "save", "label"] in await errors(save={"type": "nomeada", "label": " "})
    assert ["body", "save", "type"] in await errors(save={"type": "restauracao"})
    assert ["body", "extra"] in await errors(extra=1)
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.notes WHERE library_id = $1", env.lib) == 0


async def test_create_with_taxonomy_and_folder_in_second_brain(env: Env) -> None:
    folder = await env.folder_id("knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial")
    note = await env.create_note(
        library_id=env.second_brain,
        folder_id=folder,
        area="TEC",
        subarea="IA",
        slug="2026-11-01_TEC_IA_CORE_atencao_v01",
        frontmatter={"id_criacao": "202611010900", "tipo": "permanente", "fontes": [], "tags": []},
    )
    assert note["folder_path"] == "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"
    assert (note["area"], note["subarea"]) == ("TEC", "IA")
    unknown_lib = await env.client.post(
        "/api/v1/notes",
        json={
            "library_id": "00000000-0000-0000-0000-000000000000",
            "folder_id": None,
            "slug": "x",
            "title": "x",
            "frontmatter": {},
            "body": "",
        },
        headers=JSON,
    )
    assert unknown_lib.status_code == 404


async def test_duplicate_slug_in_same_folder_is_409(env: Env) -> None:
    await env.create_note(slug="repetido")
    res = await env.client.post(
        "/api/v1/notes",
        json={"library_id": env.lib, "folder_id": None, "slug": "repetido", "title": "x", "frontmatter": {}, "body": ""},
        headers=JSON,
    )
    assert res.status_code == 409
    assert res.json()["detail"]["current"] is None and "repetido" in res.json()["detail"]["message"]


async def test_patch_can_clear_area_and_validates_taxonomy(env: Env) -> None:
    note = await env.create_note(area="TEC", subarea="IA")
    bad = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"subarea": "MAT", "save": {"type": "manual"}}, headers=if_match(1)
    )
    assert bad.status_code == 422 and bad.json()["detail"][0]["loc"] == ["body", "subarea"]
    clear = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"area": None, "subarea": None, "save": {"type": "manual"}}, headers=if_match(1)
    )
    assert clear.status_code == 200 and clear.json()["area"] is None
    slug = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"slug": "x", "save": {"type": "manual"}}, headers=if_match(2)
    )
    assert slug.status_code == 422  # slug só muda por /rename


# ── Ressalvas da revisão do KB-T03 ──────────────────────────────────────────────────────────────────────────


async def test_patch_with_null_title_is_422_not_500(env: Env) -> None:
    note = await env.create_note()
    for field in ("title", "body", "frontmatter"):
        res = await env.client.patch(
            f"/api/v1/notes/{note['id']}", json={field: None, "save": {"type": "manual"}}, headers=if_match(1)
        )
        assert res.status_code == 422, (field, res.text)
        assert res.json()["detail"][0]["loc"] == ["body", field]
    assert await env.pool.fetchval("SELECT current_revision FROM biblo.notes WHERE id = $1", note["id"]) == 1


async def test_if_match_needs_balanced_quotes_and_star_is_409(env: Env) -> None:
    note = await env.create_note()
    for value in ('"1', '1"', "*", 'W/"1', ""):
        res = await env.client.patch(
            f"/api/v1/notes/{note['id']}", json={"body": "x", "save": {"type": "manual"}}, headers={**JSON, "If-Match": value}
        )
        assert res.status_code == 409, value
        assert res.json()["detail"]["current"]["number"] == 1
    bare = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"body": "x", "save": {"type": "manual"}}, headers={**JSON, "If-Match": "1"}
    )
    assert bare.status_code == 200


async def test_nul_character_is_422_in_the_model(env: Env) -> None:
    note = await env.create_note()
    cases = [
        ({"body": "a\u0000b"}, ["body", "body"]),
        ({"frontmatter": {"tipo": "a\u0000"}}, ["body", "frontmatter"]),
        ({"frontmatter": {"fontes": [{"url": "x\u0000"}]}}, ["body", "frontmatter"]),
        ({"frontmatter": {"chave\u0000": 1}}, ["body", "frontmatter"]),
        ({"title": "t\u0000"}, ["body", "title"]),
    ]
    for patch, loc in cases:
        res = await env.client.patch(
            f"/api/v1/notes/{note['id']}", json={**patch, "save": {"type": "manual"}}, headers=if_match(1)
        )
        assert res.status_code == 422, (patch, res.text)
        assert res.json()["detail"][0]["loc"] == loc
    created = await env.client.post(
        "/api/v1/notes",
        json={"library_id": env.lib, "folder_id": None, "slug": "s\u0000", "title": "x", "frontmatter": {}, "body": ""},
        headers=JSON,
    )
    assert created.status_code == 422 and created.json()["detail"][0]["loc"] == ["body", "slug"]
    folder = await env.client.post("/api/v1/folders", json={"library_id": env.lib, "name": "p\u0000"}, headers=JSON)
    assert folder.status_code == 422 and folder.json()["detail"][0]["loc"] == ["body", "name"]


async def test_rename_returns_etag(env: Env) -> None:
    note = await env.create_note(slug="antes")
    dry = await env.client.post(
        f"/api/v1/notes/{note['id']}/rename", json={"slug": "depois", "dry_run": True}, headers=if_match(1)
    )
    assert dry.headers["etag"] == '"1"'
    res = await env.client.post(f"/api/v1/notes/{note['id']}/rename", json={"slug": "depois"}, headers=if_match(1))
    assert res.status_code == 200 and res.headers["etag"] == '"2"'
