"""Mover nota entre bibliotecas e renomear biblioteca (spec FEAT_BIBLO_MOVER_ENTRE_BIBLIOTECAS, KB-D2)."""

from typing import Any

import pytest
from test_notes_support import JSON, TOKEN, Env, env_fixture, if_match, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.services import auth

pytestmark = needs_db


@pytest.fixture(autouse=True)
def _wire(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "_pool", env.pool)
    auth.reset_limits()


async def _library(env: Env, slug: str) -> str:
    res = await env.client.post("/api/v1/libraries", json={"slug": slug, "name": slug.title()}, headers=JSON)
    assert res.status_code == 201, res.text
    return str(res.json()["id"])


async def _links(env: Env, source: str) -> dict[str, Any]:
    rows = await env.pool.fetch(
        "SELECT target_key, target_note_id::text AS t FROM biblo.note_links WHERE source_note_id = $1::uuid", source
    )
    return {r["target_key"]: r["t"] for r in rows}


async def _index(env: Env, *note_ids: str) -> None:
    """Grava os links como o indexador faria (os testes não sobem o indexador)."""
    from app.services.indexer import Indexer

    ix = Indexer(env.pool)
    for nid in note_ids:
        assert await ix.index_note(nid)


async def _move(env: Env, note: dict[str, Any], rev: int, **body: Any) -> Any:
    payload = {"folder_id": None, **body}
    return await env.client.post(f"/api/v1/notes/{note['id']}/move", json=payload, headers=if_match(rev))


async def test_dry_run_reports_impact_and_changes_nothing(env: Env) -> None:
    dest = await _library(env, "destino")
    alvo = await env.create_note(slug="alvo", title="Alvo", body="[[so-no-destino]] [[fica-sem]]\n")
    a1 = await env.create_note(slug="cita-1", title="Cita 1", body="[[alvo]]\n")
    a2 = await env.create_note(slug="cita-2", title="Cita 2", body="[[alvo]]\n")
    await env.create_note(library_id=dest, slug="so-no-destino", title="Lá")
    await _index(env, alvo["id"], a1["id"], a2["id"])
    before = await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions")
    state = await _state(env)
    res = await _move(env, alvo, 1, library_id=dest, dry_run=True)
    assert res.status_code == 200, res.text
    impact = res.json()["impact"]
    assert [b["id"] for b in impact["backlinks_lost"]] == [a1["id"], a2["id"]]
    assert impact["unresolved_after"] == ["fica-sem"]
    assert impact["contract_errors"] == [] and impact["attachments_shared"] == []
    assert await env.pool.fetchval("SELECT library_id::text FROM biblo.notes WHERE id = $1::uuid", alvo["id"]) == env.lib
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions") == before
    assert await _state(env) == state


async def test_move_keeps_id_records_revision_and_rewires_links(env: Env) -> None:
    dest = await _library(env, "destino")
    alvo = await env.create_note(slug="alvo", title="Alvo", body="[[so-no-destino]]\n")
    cita = await env.create_note(slug="cita", title="Cita", body="[[alvo]]\n")
    espera = await env.create_note(library_id=dest, slug="espera", title="Espera", body="[[alvo]]\n")
    la = await env.create_note(library_id=dest, slug="so-no-destino", title="Lá")
    await _index(env, alvo["id"], cita["id"], espera["id"])
    assert (await _links(env, espera["id"]))["alvo"] is None  # no destino ainda não existe

    res = await _move(env, alvo, 1, library_id=dest)
    assert res.status_code == 200, res.text
    assert res.json()["id"] == alvo["id"] and res.json()["library_id"] == dest
    assert res.headers["ETag"] == '"2"'
    msg = await env.pool.fetchval("SELECT message FROM biblo.note_revisions WHERE note_id = $1::uuid AND number = 2", alvo["id"])
    assert msg == "Movida para destino/"
    assert (await _links(env, cita["id"]))["alvo"] is None  # a da origem perdeu
    assert (await _links(env, espera["id"]))["alvo"] == alvo["id"]  # a do destino achou
    assert (await _links(env, alvo["id"]))["so-no-destino"] == la["id"]  # os dela, contra o destino


async def _attach(env: Env, library_id: str, data: bytes, name: str, note_id: str | None = None) -> str:
    form = {"library_id": library_id, **({"note_id": note_id} if note_id else {})}
    res = await env.client.post("/api/v1/attachments", files={"file": (name, data, "text/plain")}, data=form, headers=TOKEN)
    assert res.status_code == 201, res.text
    return str(res.json()["id"])


async def _state(env: Env) -> tuple[Any, ...]:
    """Tudo o que um move recusado não pode mudar."""
    return (
        await env.pool.fetch("SELECT id, library_id, folder_id, current_revision FROM biblo.notes ORDER BY id"),
        await env.pool.fetch("SELECT id, library_id, folder_id, name FROM biblo.attachments ORDER BY id"),
        await env.pool.fetch("SELECT * FROM biblo.note_links ORDER BY source_note_id, target_key"),
        await env.pool.fetch("SELECT * FROM biblo.note_attachments ORDER BY note_id, attachment_id"),
    )


async def test_exclusive_attachment_moves_shared_or_colliding_one_blocks(env: Env) -> None:
    dest = await _library(env, "destino")
    alvo = await env.create_note(slug="alvo", title="Alvo", body="[[outra]]\n")
    outra = await env.create_note(slug="outra", title="Outra")
    await _index(env, alvo["id"])
    so_dela = await _attach(env, env.lib, b"so dela", "foto.txt", alvo["id"])
    shared = await _attach(env, env.lib, b"compartilhado", "comum.txt", outra["id"])
    await env.pool.execute("INSERT INTO biblo.note_attachments VALUES ($1::uuid, $2::uuid)", alvo["id"], shared)

    before = await _state(env)
    blocked = await _move(env, alvo, 1, library_id=dest)
    assert blocked.status_code == 409 and "comum.txt" in blocked.json()["detail"]["message"]
    assert await _state(env) == before

    await env.pool.execute(
        "DELETE FROM biblo.note_attachments WHERE note_id = $1::uuid AND attachment_id = $2::uuid", alvo["id"], shared
    )
    # no destino já existe um anexo de mesmo nome na raiz: a nota passaria a mostrar o dele → recusa
    there = await _attach(env, dest, b"outro", "foto.txt")
    dry = (await _move(env, alvo, 1, library_id=dest, dry_run=True)).json()["impact"]
    assert dry["attachments_conflict"] == ["foto.txt"] and dry["attachments_moved"] == []
    before = await _state(env)
    collide = await _move(env, alvo, 1, library_id=dest)
    assert collide.status_code == 409 and "foto.txt" in collide.json()["detail"]["message"]
    assert await _state(env) == before

    await env.pool.execute("UPDATE biblo.attachments SET name = 'foto-de-la.txt' WHERE id = $1::uuid", there)
    res = await _move(env, alvo, 1, library_id=dest)
    assert res.status_code == 200, res.text
    assert res.json()["impact"]["attachments_moved"] == ["foto.txt"]
    row = await env.pool.fetchrow(
        "SELECT library_id::text AS lib, folder_id, name FROM biblo.attachments WHERE id = $1::uuid", so_dela
    )
    assert (row["lib"], row["folder_id"], row["name"]) == (dest, None, "foto.txt")


async def test_two_exclusive_attachments_with_the_same_name_conflict(env: Env) -> None:
    dest = await _library(env, "destino")
    alvo = await env.create_note(slug="alvo", title="Alvo")
    pasta = await env.client.post("/api/v1/folders", json={"library_id": env.lib, "name": "p"}, headers=JSON)
    a = await _attach(env, env.lib, b"um", "x.txt", alvo["id"])
    await _attach(env, env.lib, b"dois", "y.txt", alvo["id"])
    await env.pool.execute(
        "UPDATE biblo.attachments SET folder_id = $1::uuid, name = 'y.txt' WHERE id = $2::uuid", pasta.json()["id"], a
    )
    dry = (await _move(env, alvo, 1, library_id=dest, dry_run=True)).json()["impact"]
    assert dry["attachments_conflict"] == ["y.txt"]
    before = await _state(env)
    assert (await _move(env, alvo, 1, library_id=dest)).status_code == 409
    assert await _state(env) == before


async def test_note_from_a_vegapunk_delivery_moves_and_keeps_its_delivery_record(env: Env) -> None:
    dest = await _library(env, "destino")
    res = await env.client.post("/api/v1/clients", json={"name": "vegapunk", "scopes": ["ler", "publicar"]}, headers=JSON)
    vega = {"Authorization": f"Bearer {res.json()['token']}", "Content-Type": "application/json", "Idempotency-Key": "item-1"}
    payload = {
        "type": "criar",
        "library_id": env.lib,
        "folder_id": None,
        "slug": "entregue",
        "title": "Entregue",
        "area": "TEC",
        "subarea": "IA",
        "frontmatter": {"tipo": "permanente", "fontes": ["https://exemplo.org/a"]},
        "body": "# Entregue\n",
        "source": {"url": "https://exemplo.org/a", "title": "Artigo", "kind": "web"},
    }
    delivered = await env.client.post("/api/v1/deliveries", json=payload, headers=vega)
    assert delivered.status_code in (200, 201), delivered.text
    note_id = delivered.json()["note_id"]
    note = {"id": note_id}
    dry = await _move(env, note, 1, library_id=dest, dry_run=True)
    assert dry.status_code == 200 and dry.json()["impact"]["deliveries"] == 1
    res = await _move(env, note, 1, library_id=dest)
    assert res.status_code == 200, res.text
    assert res.json()["library_id"] == dest and res.json()["impact"]["deliveries"] == 1
    row = await env.pool.fetchrow(
        "SELECT library_id::text AS lib, note_id::text AS note FROM biblo.deliveries WHERE note_id = $1::uuid", note_id
    )
    assert dict(row) == {"lib": env.lib, "note": note_id}  # o registro é histórico: diz onde a entrega chegou


async def test_origin_links_reresolve_to_a_same_slug_note_left_behind(env: Env) -> None:
    dest = await _library(env, "destino")
    pasta = await env.client.post("/api/v1/folders", json={"library_id": env.lib, "name": "p"}, headers=JSON)
    alvo = await env.create_note(slug="alvo", title="Alvo")
    gemea = await env.create_note(slug="alvo", title="Alvo gêmea", folder_id=pasta.json()["id"])
    cita = await env.create_note(slug="cita", title="Cita", body="[[alvo]]\n")
    await _index(env, cita["id"])
    assert (await _links(env, cita["id"]))["alvo"] == alvo["id"]  # a mais antiga ganha
    dry = (await _move(env, alvo, 1, library_id=dest, dry_run=True)).json()["impact"]
    assert dry["backlinks_lost"] == []  # vai achar a gêmea
    assert (await _move(env, alvo, 1, library_id=dest)).status_code == 200
    assert (await _links(env, cita["id"]))["alvo"] == gemea["id"]


async def test_dry_run_errors(env: Env) -> None:
    dest = await _library(env, "destino")
    missing = {"id": "00000000-0000-0000-0000-000000000000"}
    assert (await _move(env, missing, 1, dry_run=True)).status_code == 404
    assert (await _move(env, missing, 1, library_id=dest, dry_run=True)).status_code == 404
    arch = await env.create_note(slug="arq", title="Arq")
    await env.client.delete(f"/api/v1/notes/{arch['id']}", headers=if_match(1))
    assert (await _move(env, arch, 2, library_id=dest, dry_run=True)).status_code == 409


async def test_contract_of_destination_is_enforced(env: Env) -> None:
    alvo = await env.create_note(slug="fora-do-padrao", title="Fora")
    dry = await _move(env, alvo, 1, library_id=env.second_brain, dry_run=True)
    assert dry.status_code == 200 and dry.json()["impact"]["contract_errors"]
    res = await _move(env, alvo, 1, library_id=env.second_brain)
    assert res.status_code == 422
    assert await env.pool.fetchval("SELECT library_id::text FROM biblo.notes WHERE id = $1::uuid", alvo["id"]) == env.lib


async def test_destination_folder_slug_and_if_match(env: Env) -> None:
    dest = await _library(env, "destino")
    alvo = await env.create_note(slug="alvo", title="Alvo")
    folder_here = await env.client.post("/api/v1/folders", json={"library_id": env.lib, "name": "aqui"}, headers=JSON)
    folder_there = await env.client.post("/api/v1/folders", json={"library_id": dest, "name": "la"}, headers=JSON)
    # pasta da origem com library_id do destino → 422
    assert (await _move(env, alvo, 1, library_id=dest, folder_id=folder_here.json()["id"])).status_code == 422
    # pasta do destino sem library_id → 422, como hoje
    assert (await _move(env, alvo, 1, folder_id=folder_there.json()["id"])).status_code == 422
    # sem library_id, mover de pasta na mesma biblioteca continua igual
    assert (await _move(env, alvo, 1, folder_id=folder_here.json()["id"])).status_code == 200
    stale = await _move(env, alvo, 1, library_id=dest)  # If-Match velho, sem colisão
    assert stale.status_code == 409 and "mudou" in stale.json()["detail"]["message"]
    await env.create_note(library_id=dest, slug="alvo", title="Já existe")
    taken = await _move(env, alvo, 2, library_id=dest)
    assert taken.status_code == 409 and "Já existe" in taken.json()["detail"]["message"]


async def test_service_token_cannot_move_or_rename(env: Env) -> None:
    dest = await _library(env, "destino")
    alvo = await env.create_note(slug="alvo", title="Alvo")
    res = await env.client.post("/api/v1/clients", json={"name": "agente", "scopes": ["ler", "escrever"]}, headers=JSON)
    bearer = {"Authorization": f"Bearer {res.json()['token']}", "Content-Type": "application/json", "If-Match": '"1"'}
    move = await env.client.post(f"/api/v1/notes/{alvo['id']}/move", json={"folder_id": None, "library_id": dest}, headers=bearer)
    assert move.status_code == 403
    assert (await env.client.patch(f"/api/v1/libraries/{dest}", json={"name": "x"}, headers=bearer)).status_code == 403


async def test_rename_library_changes_only_name(env: Env) -> None:
    note = await env.create_note(slug="fica", title="Fica")
    res = await env.client.patch(f"/api/v1/libraries/{env.lib}", json={"name": "Leituras 2026"}, headers=JSON)
    assert res.status_code == 200 and res.json()["name"] == "Leituras 2026" and res.json()["slug"] == "rascunhos"
    assert await env.pool.fetchval("SELECT library_id::text FROM biblo.notes WHERE id = $1::uuid", note["id"]) == env.lib
    assert (await env.client.patch(f"/api/v1/libraries/{env.lib}", json={"slug": "x"}, headers=JSON)).status_code == 422
    assert (await env.client.patch(f"/api/v1/libraries/{env.lib}", json={"name": "  "}, headers=JSON)).status_code == 422
