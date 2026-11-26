"""Grafo sem carregar a biblioteca inteira (D7): filtros e limite no banco, grafo local salto a salto."""

import pytest
from test_notes_support import JSON, TOKEN, Env, env_fixture, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.services.indexer import Indexer

pytestmark = needs_db


@pytest.fixture(autouse=True)
def _wire(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "_pool", env.pool)


async def _seed(env: Env) -> dict[str, str]:
    """hub ← a, b, c; a → b; d isolada; e só com link quebrado. Cadeia: c → x → y (y a 2 saltos de c)."""
    ids = {}
    ids["hub"] = (await env.create_note(slug="hub", title="Hub", body="sozinho\n"))["id"]
    ids["a"] = (await env.create_note(slug="a", title="A", body="[[hub]] [[b]]\n"))["id"]
    ids["b"] = (await env.create_note(slug="b", title="B", body="[[hub]]\n"))["id"]
    ids["c"] = (await env.create_note(slug="c", title="C", body="[[hub]] [[x]]\n"))["id"]
    ids["x"] = (await env.create_note(slug="x", title="X", body="[[y]]\n"))["id"]
    ids["y"] = (await env.create_note(slug="y", title="Y", body="fim\n"))["id"]
    ids["d"] = (await env.create_note(slug="d", title="D", body="nada\n"))["id"]
    ids["e"] = (await env.create_note(slug="e", title="E", body="[[sumiu]]\n"))["id"]
    await Indexer(env.pool).reconcile(force=True)
    return ids


def _note_ids(graph: dict) -> set[str]:
    return {n["note_id"] for n in graph["nodes"] if n["note_id"]}


async def test_global_graph_limit_keeps_most_linked_and_flags_truncation(env: Env) -> None:
    ids = await _seed(env)
    full = (await env.client.get(f"/api/v1/graph?library_id={env.lib}", headers=TOKEN)).json()
    assert full["truncated"] is False and full["total_notes"] == 8 and len(_note_ids(full)) == 8
    assert [n["title"] for n in full["nodes"] if n["note_id"]] == sorted(n["title"] for n in full["nodes"] if n["note_id"])

    top = (await env.client.get(f"/api/v1/graph?library_id={env.lib}&limit=1", headers=TOKEN)).json()
    assert top["truncated"] is True and top["total_notes"] == 8
    assert _note_ids(top) == {ids["hub"]}  # 3 links de entrada: a mais ligada
    assert top["edges"] == []  # aresta só entre notas incluídas

    cut = (await env.client.get(f"/api/v1/graph?library_id={env.lib}&limit=4", headers=TOKEN)).json()
    kept = _note_ids(cut)
    assert len(kept) == 4 and ids["d"] not in kept
    targets = {e["target"] for e in cut["edges"]}
    assert all(t.startswith("missing:") or t.removeprefix("note:") in kept for t in targets)


async def test_global_graph_filters_in_the_database(env: Env) -> None:
    await env.create_note(slug="t1", title="T1", body="#ia\n", area="TEC", subarea="IA")
    await env.create_note(slug="t2", title="T2", body="texto\n")
    await Indexer(env.pool).reconcile(force=True)
    by_area = (await env.client.get(f"/api/v1/graph?library_id={env.lib}&area=TEC", headers=TOKEN)).json()
    assert [n["title"] for n in by_area["nodes"]] == ["T1"] and by_area["total_notes"] == 1


async def test_local_graph_walks_hops_only(env: Env) -> None:
    ids = await _seed(env)
    one = (await env.client.get(f"/api/v1/graph/local?note_id={ids['c']}&depth=1", headers=TOKEN)).json()
    assert _note_ids(one) == {ids["c"], ids["hub"], ids["x"]}
    two = (await env.client.get(f"/api/v1/graph/local?note_id={ids['c']}&depth=2", headers=TOKEN)).json()
    assert _note_ids(two) == {ids["c"], ids["hub"], ids["x"], ids["a"], ids["b"], ids["y"]}
    assert ids["d"] not in _note_ids(two)
    broken = (await env.client.get(f"/api/v1/graph/local?note_id={ids['e']}&depth=1", headers=TOKEN)).json()
    assert [n["id"] for n in broken["nodes"] if n["unresolved"]] == ["missing:sumiu"]


async def test_local_graph_crosses_libraries(env: Env) -> None:
    res = await env.client.post("/api/v1/libraries", json={"slug": "leituras", "name": "Leituras"}, headers=JSON)
    other = res.json()["id"]
    kafka = await env.create_note(library_id=other, slug="kafka", title="Kafka")
    cita = await env.create_note(slug="cita", title="Cita", body="[[leituras/kafka]]\n")
    await Indexer(env.pool).reconcile(force=True)
    g = (await env.client.get(f"/api/v1/graph/local?note_id={kafka['id']}&depth=1", headers=TOKEN)).json()
    assert _note_ids(g) == {kafka["id"], cita["id"]}
    assert {"source": f"note:{cita['id']}", "target": f"note:{kafka['id']}"} in g["edges"]
