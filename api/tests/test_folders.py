"""Pastas, bibliotecas e árvore (KB-T03, § 3.2). Integridade de pastas fica na API (achado da revisão do KB-T01)."""

from test_notes_support import JSON, TOKEN, Env, env_fixture, if_match, needs_db, template_db_fixture  # noqa: F401

pytestmark = needs_db


async def _folder(env: Env, name: str, parent_id: str | None = None, library_id: str | None = None) -> dict[str, object]:
    res = await env.client.post(
        "/api/v1/folders", json={"library_id": library_id or env.lib, "parent_id": parent_id, "name": name}, headers=JSON
    )
    assert res.status_code == 201, res.text
    return dict(res.json())


async def test_create_folder_builds_path_from_parent(env: Env) -> None:
    root = await _folder(env, "projetos")
    child = await _folder(env, "biblo", str(root["id"]))
    assert root == {"id": root["id"], "library_id": env.lib, "parent_id": None, "name": "projetos", "path": "projetos"}
    assert child["path"] == "projetos/biblo" and child["parent_id"] == root["id"]
    dup = await env.client.post(
        "/api/v1/folders", json={"library_id": env.lib, "parent_id": root["id"], "name": "biblo"}, headers=JSON
    )
    assert dup.status_code == 409


async def test_create_folder_validates_name_and_parent(env: Env) -> None:
    for bad in ("", " ", "a/b", "a\\b", ".", "..", " x"):
        res = await env.client.post("/api/v1/folders", json={"library_id": env.lib, "parent_id": None, "name": bad}, headers=JSON)
        assert res.status_code == 422, bad
        assert res.json()["detail"][0]["loc"] == ["body", "name"]
    other = await env.folder_id("knowledge")
    res = await env.client.post("/api/v1/folders", json={"library_id": env.lib, "parent_id": other, "name": "x"}, headers=JSON)
    assert res.status_code == 422 and res.json()["detail"][0]["loc"] == ["body", "parent_id"]
    missing = await env.client.post(
        "/api/v1/folders",
        json={"library_id": "00000000-0000-0000-0000-000000000000", "parent_id": None, "name": "x"},
        headers=JSON,
    )
    assert missing.status_code == 404


async def test_list_folders_of_library(env: Env) -> None:
    await _folder(env, "b")
    await _folder(env, "a")
    res = await env.client.get("/api/v1/folders", params={"library_id": env.lib}, headers=TOKEN)
    assert [f["path"] for f in res.json()] == ["a", "b"]
    seeded = (await env.client.get("/api/v1/folders", params={"library_id": env.second_brain}, headers=TOKEN)).json()
    assert "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial" in {f["path"] for f in seeded}


async def test_rename_folder_updates_descendant_paths_and_note_paths(env: Env) -> None:
    a = await _folder(env, "a")
    b = await _folder(env, "b", str(a["id"]))
    c = await _folder(env, "c", str(b["id"]))
    note = await env.create_note(folder_id=c["id"])
    res = await env.client.patch(f"/api/v1/folders/{a['id']}", json={"name": "alfa"}, headers=JSON)
    assert res.status_code == 200 and res.json()["path"] == "alfa"
    paths = {
        f["id"]: f["path"]
        for f in (await env.client.get("/api/v1/folders", params={"library_id": env.lib}, headers=TOKEN)).json()
    }
    assert paths[b["id"]] == "alfa/b" and paths[c["id"]] == "alfa/b/c"
    got = (await env.client.get(f"/api/v1/notes/{note['id']}", headers=TOKEN)).json()
    assert got["folder_path"] == "alfa/b/c" and got["current_revision"] == 1  # mover pasta não cria revisão de nota


async def test_move_folder_keeps_paths_coherent_and_refuses_cycles(env: Env) -> None:
    a = await _folder(env, "a")
    b = await _folder(env, "b", str(a["id"]))
    x = await _folder(env, "x")
    moved = await env.client.patch(f"/api/v1/folders/{b['id']}", json={"parent_id": x["id"]}, headers=JSON)
    assert moved.status_code == 200 and moved.json()["path"] == "x/b"
    to_root = await env.client.patch(f"/api/v1/folders/{b['id']}", json={"parent_id": None}, headers=JSON)
    assert to_root.json()["path"] == "b" and to_root.json()["parent_id"] is None
    await env.client.patch(f"/api/v1/folders/{b['id']}", json={"parent_id": a["id"]}, headers=JSON)
    for target in (a["id"], b["id"]):  # para dentro de si ou de uma descendente
        res = await env.client.patch(f"/api/v1/folders/{a['id']}", json={"parent_id": target}, headers=JSON)
        assert res.status_code == 422, target
        assert res.json()["detail"][0]["loc"] == ["body", "parent_id"]
    other = await env.folder_id("knowledge")
    cross = await env.client.patch(f"/api/v1/folders/{a['id']}", json={"parent_id": other}, headers=JSON)
    assert cross.status_code == 422
    clash_target = await _folder(env, "b", str(x["id"]))
    clash = await env.client.patch(f"/api/v1/folders/{b['id']}", json={"parent_id": x["id"]}, headers=JSON)
    assert clash.status_code == 409 and clash_target
    rows = await env.pool.fetch(
        "SELECT f.path, p.path AS parent_path, f.name FROM biblo.folders f LEFT JOIN biblo.folders p ON p.id = f.parent_id"
        " WHERE f.library_id = $1",
        env.lib,
    )
    for r in rows:
        assert r["path"] == (f"{r['parent_path']}/{r['name']}" if r["parent_path"] else r["name"])


async def test_delete_folder_only_when_empty(env: Env) -> None:
    a = await _folder(env, "a")
    b = await _folder(env, "b", str(a["id"]))
    assert (await env.client.delete(f"/api/v1/folders/{a['id']}", headers=TOKEN)).status_code == 409
    note = await env.create_note(folder_id=b["id"])
    await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(1))  # arquivada ainda ocupa a pasta
    assert (await env.client.delete(f"/api/v1/folders/{b['id']}", headers=TOKEN)).status_code == 409
    empty = await _folder(env, "vazia")
    assert (await env.client.delete(f"/api/v1/folders/{empty['id']}", headers=TOKEN)).status_code == 204
    assert (await env.client.delete(f"/api/v1/folders/{empty['id']}", headers=TOKEN)).status_code == 404


async def test_delete_folder_recursive_removes_empty_tree_at_once(env: Env) -> None:
    a = await _folder(env, "a")
    b = await _folder(env, "b", str(a["id"]))
    await _folder(env, "c", str(b["id"]))
    irma = await _folder(env, "a-irma")  # prefixo parecido, fora da árvore
    res = await env.client.delete(f"/api/v1/folders/{a['id']}?recursive=true", headers=TOKEN)
    assert res.status_code == 204
    left = await env.pool.fetch("SELECT id::text AS id FROM biblo.folders WHERE library_id = $1::uuid", env.lib)
    assert [r["id"] for r in left] == [str(irma["id"])]


async def test_delete_folder_recursive_with_content_is_409_and_changes_nothing(env: Env) -> None:
    """D4: anexo numa subpasta funda barra tudo, e nenhuma subpasta vazia some antes."""
    a = await _folder(env, "a")
    vazia = await _folder(env, "vazia", str(a["id"]))
    funda = await _folder(env, "funda", str(a["id"]))
    up = await env.client.post(
        "/api/v1/attachments", files={"file": ("x.txt", b"x", "text/plain")}, data={"library_id": env.lib}, headers=TOKEN
    )
    await env.pool.execute("UPDATE biblo.attachments SET folder_id = $1::uuid WHERE id = $2::uuid", funda["id"], up.json()["id"])
    before = await env.pool.fetchval("SELECT count(*) FROM biblo.folders WHERE library_id = $1::uuid", env.lib)
    res = await env.client.delete(f"/api/v1/folders/{a['id']}?recursive=true", headers=TOKEN)
    assert res.status_code == 409
    assert "1 anexo" in res.json()["detail"]["message"] and "nada foi alterado" in res.json()["detail"]["message"]
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.folders WHERE library_id = $1::uuid", env.lib) == before
    assert await env.pool.fetchval("SELECT EXISTS (SELECT 1 FROM biblo.folders WHERE id = $1::uuid)", vazia["id"])
    note = await env.create_note(folder_id=vazia["id"])
    await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(1))  # arquivada também barra
    res = await env.client.delete(f"/api/v1/folders/{vazia['id']}?recursive=true", headers=TOKEN)
    assert res.status_code == 409 and "1 nota (mesmo arquivada)" in res.json()["detail"]["message"]


async def test_libraries_list_get_create(env: Env) -> None:
    libs = (await env.client.get("/api/v1/libraries", headers=TOKEN)).json()
    sb = next(lib for lib in libs if lib["slug"] == "second-brain")
    assert sb["validate_contract"] is True and set(sb) == {"id", "slug", "name", "description", "validate_contract"}
    res = await env.client.post("/api/v1/libraries", json={"slug": "leituras", "name": "Leituras"}, headers=JSON)
    assert res.status_code == 201
    assert res.json()["validate_contract"] is False and res.json()["description"] == ""
    got = await env.client.get(f"/api/v1/libraries/{res.json()['id']}", headers=TOKEN)
    assert got.json()["slug"] == "leituras"
    dup = await env.client.post("/api/v1/libraries", json={"slug": "leituras", "name": "x"}, headers=JSON)
    assert dup.status_code == 409
    bad = await env.client.post("/api/v1/libraries", json={"slug": "Com Espaço", "name": "x"}, headers=JSON)
    assert bad.status_code == 422 and bad.json()["detail"][0]["loc"] == ["body", "slug"]


async def test_tree_nests_folders_and_active_notes(env: Env) -> None:
    a = await _folder(env, "a")
    b = await _folder(env, "b", str(a["id"]))
    n1 = await env.create_note(folder_id=b["id"], title="Zeta")
    await env.create_note(folder_id=b["id"], title="Alfa")
    root_note = await env.create_note(title="Na raiz")
    gone = await env.create_note(folder_id=b["id"], title="Arquivada")
    await env.client.delete(f"/api/v1/notes/{gone['id']}", headers=if_match(1))
    res = await env.client.get(f"/api/v1/libraries/{env.lib}/tree", headers=TOKEN)
    assert res.status_code == 200
    tree = res.json()
    assert tree["library"]["id"] == env.lib
    assert [n["id"] for n in tree["notes"]] == [root_note["id"]]
    top = tree["folders"][0]
    assert (top["name"], top["path"], top["notes"]) == ("a", "a", [])
    inner = top["folders"][0]
    assert inner["path"] == "a/b" and [n["title"] for n in inner["notes"]] == ["Alfa", "Zeta"]
    assert set(inner["notes"][1]) == {"id", "library_id", "slug", "title", "area", "subarea", "status"}
    assert inner["notes"][1]["id"] == n1["id"]
    sb = (await env.client.get(f"/api/v1/libraries/{env.second_brain}/tree", headers=TOKEN)).json()
    assert [f["name"] for f in sb["folders"]] == ["knowledge", "recursos"]
    assert len(sb["folders"][0]["folders"]) == 11
    assert (await env.client.get("/api/v1/libraries/00000000-0000-0000-0000-000000000000/tree", headers=TOKEN)).status_code == 404
