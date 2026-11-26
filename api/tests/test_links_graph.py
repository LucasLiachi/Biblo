"""KB-T10a: links, backlinks, resolução, grafo e tags. Sem Postgres: serviço puro e rotas com conexão falsa.

Os testes de banco real (BIBLO_TEST_DB=1) ficam no mesmo padrão dos demais; aqui o SQL é substituído por linhas prontas.
"""

from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest

from app.main import app
from app.middlewares.access import HUMAN, require_read
from app.services import links_graph as lg
from app.services import notes_deps

LIB, A, B, C, ARCH = (f"00000000-0000-0000-0000-00000000000{i}" for i in (1, 2, 3, 4, 5))
MISSING = "00000000-0000-0000-0000-0000000000ff"


def note(i: str, title: str, **kw: Any) -> dict[str, Any]:
    return {"id": i, "library_id": LIB, "slug": title.lower(), "title": title, "area": None, "subarea": None, "tags": [], **kw}


# --- partes puras ------------------------------------------------------------------------------------------


def test_link_details_extracts_section_and_alias_ignoring_code() -> None:
    body = "[[Attention|atenção]] e [[Embeddings#Definição]] e ![[Img.png]]\n`[[Codigo]]`"
    d = lg.link_details(body)
    assert d["attention"] == (None, "atenção") and d["embeddings"] == ("Definição", None)
    assert "codigo" not in d


def test_link_line_and_mention_line() -> None:
    body = "intro\nveja [[Attention|a]] aqui\nfim"
    assert lg.link_line(body, "attention") == "veja [[Attention|a]] aqui"
    assert lg.mention_line("[[Attention]] só link\nfala de attention solto", "Attention") == "fala de attention solto"
    assert lg.mention_line("só [[Attention]]", "Attention") == ""


def test_local_graph_depth_and_broken_links() -> None:
    notes = [note(A, "A"), note(B, "B"), note(C, "C")]
    links = [
        {"source_id": A, "target_key": "b", "target_note_id": B},
        {"source_id": B, "target_key": "c", "target_note_id": C},
        {"source_id": A, "target_key": "sumiu", "target_note_id": None},
        {"source_id": A, "target_key": "arq", "target_note_id": ARCH},  # alvo fora do conjunto: omitido
    ]
    g1 = lg.build_graph(notes, links, center=A, depth=1)
    ids = {n["id"] for n in g1["nodes"]}
    assert ids == {f"note:{A}", f"note:{B}", "missing:sumiu"} and g1["center"] == f"note:{A}" and g1["depth"] == 1
    assert {"source": f"note:{A}", "target": "missing:sumiu"} in g1["edges"]
    assert [n["is_center"] for n in g1["nodes"] if n["id"] == f"note:{A}"] == [True]
    missing = next(n for n in g1["nodes"] if n["unresolved"])
    assert missing["note_id"] is None and missing["title"] == "sumiu"
    g2 = lg.build_graph(notes, links, center=A, depth=2)
    assert f"note:{C}" in {n["id"] for n in g2["nodes"]}
    # entrada conta como vizinhança: do centro C, B (que aponta para C) entra
    assert f"note:{B}" in {n["id"] for n in lg.build_graph(notes, links, center=C, depth=1)["nodes"]}


def test_global_graph_has_no_center() -> None:
    g = lg.build_graph([note(A, "A")], [], center=None, depth=None)
    assert g["center"] is None and g["depth"] is None and g["edges"] == []


# --- rotas com conexão falsa -------------------------------------------------------------------------------


class FakeConn:
    def __init__(self, data: dict[str, Any]) -> None:
        self.data = data
        self.calls: list[tuple[str, tuple[Any, ...]]] = []

    async def fetch(self, sql: str, *args: Any) -> list[dict[str, Any]]:
        self.calls.append((sql, args))
        return list(self.data.get(sql, []))

    async def fetchrow(self, sql: str, *args: Any) -> dict[str, Any] | None:
        self.calls.append((sql, args))
        return next((r for r in self.data.get(sql, []) if r["id"] == args[0]), None)

    async def fetchval(self, sql: str, *args: Any) -> Any:
        self.calls.append((sql, args))
        return self.data.get(sql)


class FakePool:
    def __init__(self, conn: FakeConn) -> None:
        self.conn = conn

    def acquire(self) -> "FakePool":
        return self

    async def __aenter__(self) -> FakeConn:
        return self.conn

    async def __aexit__(self, *exc: object) -> None:
        return None


@pytest.fixture(name="conn")
def conn_fixture() -> FakeConn:
    ref = {"library_id": LIB, "area": None, "subarea": None, "status": "ativa"}
    return FakeConn(
        {
            lg.NOTE_SQL: [
                {
                    "id": A,
                    "library_id": LIB,
                    "title": "Attention",
                    "status": "ativa",
                    "body": "ver [[Embeddings#Def|emb]] e [[sumiu]]",
                }
            ],
            lg.OUTGOING_SQL: [
                {"target_key": "embeddings", "target_note_id": B, "target_title": "Embeddings"},
                {"target_key": "sumiu", "target_note_id": None, "target_title": None},
            ],
            lg.BACKLINKS_SQL: [
                {"id": B, "slug": "b", "title": "B", "body": "x\nusa [[Attention]]", "target_key": "attention", **ref},
            ],
            lg.MENTIONS_SQL: [
                {"id": B, "slug": "b", "title": "B", "body": "usa [[Attention]]", **ref},
                {"id": C, "slug": "c", "title": "C", "body": "fala de attention aqui", **ref},
            ],
            lg.TAGS_SQL: [{"name": "ia", "count": 2}],
            lg.GRAPH_NOTES_SQL: [
                {"id": A, "library_id": LIB, "title": "Attention", "area": "TEC", "subarea": "IA", "tags": ["ia"]},
                {"id": B, "library_id": LIB, "title": "B", "area": "HUM", "subarea": None, "tags": []},
            ],
            lg.GRAPH_NOTES_BY_ID_SQL: [
                {"id": A, "library_id": LIB, "title": "Attention", "area": "TEC", "subarea": "IA", "tags": ["ia"]},
                {"id": B, "library_id": LIB, "title": "B", "area": "HUM", "subarea": None, "tags": []},
            ],
            lg.GRAPH_LINKS_SQL: [{"source_id": A, "target_key": "b", "target_note_id": B}],
            lg.GRAPH_COUNT_SQL: 2,
            lg.NEIGHBORS_SQL: [{"source_id": A, "target_id": B}],
            lg.SLUG_IN_LIBRARY_SQL: B,
        }
    )


@pytest.fixture(name="client")
async def client_fixture(conn: FakeConn) -> AsyncIterator[httpx.AsyncClient]:
    app.dependency_overrides[notes_deps.get_pool] = lambda: FakePool(conn)
    app.dependency_overrides[require_read] = lambda: HUMAN
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        yield c
    app.dependency_overrides.pop(notes_deps.get_pool, None)
    app.dependency_overrides.pop(require_read, None)


async def test_outgoing_shape_with_broken_link(client: httpx.AsyncClient) -> None:
    res = await client.get(f"/api/v1/notes/{A}/links")
    assert res.status_code == 200
    assert res.json() == {
        "note_id": A,
        "outgoing": [
            {"target_key": "embeddings", "section": "Def", "alias": "emb", "target_note_id": B, "target_title": "Embeddings"},
            {"target_key": "sumiu", "section": None, "alias": None, "target_note_id": None, "target_title": None},
        ],
    }


async def test_backlinks_and_mentions_exclude_already_linked(client: httpx.AsyncClient) -> None:
    body = (await client.get(f"/api/v1/notes/{A}/backlinks")).json()
    assert body["note_id"] == A
    assert [(b["note"]["id"], b["snippet"]) for b in body["backlinks"]] == [(B, "usa [[Attention]]")]
    assert body["backlinks"][0]["note"].keys() >= {"id", "library_id", "slug", "title", "area", "subarea", "status"}
    assert [(m["note"]["id"], m["snippet"]) for m in body["mentions"]] == [(C, "fala de attention aqui")]


async def test_unknown_note_is_404_on_every_note_route(client: httpx.AsyncClient) -> None:
    paths = [f"/api/v1/notes/{MISSING}/links", f"/api/v1/notes/{MISSING}/backlinks", f"/api/v1/graph/local?note_id={MISSING}"]
    for path in paths:
        assert (await client.get(path)).status_code == 404, path


async def test_resolve_passes_library_and_slug(client: httpx.AsyncClient, conn: FakeConn) -> None:
    res = await client.get(f"/api/v1/links/resolve?library_id={LIB}&target=Pasta/Embeddings.md")
    assert res.json() == {"target": "Pasta/Embeddings.md", "note_id": B}
    assert conn.calls[-1] == (lg.SLUG_IN_LIBRARY_SQL, (LIB, "embeddings", None))
    conn.data[lg.SLUG_IN_LIBRARY_SQL] = None
    assert (await client.get(f"/api/v1/links/resolve?library_id={LIB}&target=x")).json()["note_id"] is None


async def test_local_and_global_graph(client: httpx.AsyncClient, conn: FakeConn) -> None:
    local = (await client.get(f"/api/v1/graph/local?note_id={A}&depth=1")).json()
    assert local["center"] == f"note:{A}" and len(local["edges"]) == 1
    assert (await client.get(f"/api/v1/graph/local?note_id={A}&depth=3")).status_code == 422
    whole = (await client.get("/api/v1/graph")).json()
    assert whole["center"] is None and len(whole["nodes"]) == 2
    assert whole["total_notes"] == 2 and whole["truncated"] is False
    # área, tag e limite vão para o banco (D7): a rota passa os filtros, não filtra em memória
    await client.get("/api/v1/graph?tag=ia&area=HUM&limit=5")
    assert [c for c in conn.calls if c[0] == lg.GRAPH_NOTES_SQL][-1][1] == (None, "HUM", "ia", 5)
    assert (await client.get("/api/v1/graph?limit=0")).status_code == 422
    assert (await client.get(f"/api/v1/graph?limit={lg.GRAPH_MAX_LIMIT + 1}")).status_code == 422


async def test_tags(client: httpx.AsyncClient) -> None:
    assert (await client.get("/api/v1/tags")).json() == [{"name": "ia", "count": 2}]


async def test_routes_require_authentication() -> None:
    app.dependency_overrides.pop(require_read, None)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        for path in (f"/api/v1/notes/{A}/links", f"/api/v1/notes/{A}/backlinks", "/api/v1/tags", "/api/v1/graph"):
            assert (await c.get(path)).status_code == 401, path


async def test_link_to_archived_target_is_reported_broken(client: httpx.AsyncClient, conn: FakeConn) -> None:
    # O join já filtra alvo ativo (t.title nulo) mas o id antigo continua em note_links: não pode vazar.
    conn.data[lg.OUTGOING_SQL] = [{"target_key": "velha", "target_note_id": B, "target_title": None}]
    out = (await client.get(f"/api/v1/notes/{A}/links")).json()["outgoing"]
    assert out[0]["target_note_id"] is None and out[0]["target_title"] is None
    assert "t.id::text AS target_note_id" in lg.OUTGOING_SQL


async def test_local_graph_of_archived_center_is_404(client: httpx.AsyncClient, conn: FakeConn) -> None:
    conn.data[lg.NOTE_SQL] = [{"id": A, "library_id": LIB, "title": "X", "body": "", "status": "arquivada"}]
    assert (await client.get(f"/api/v1/graph/local?note_id={A}")).status_code == 404
    assert (await client.get(f"/api/v1/notes/{A}/links")).status_code == 200  # leitura da própria nota segue valendo


async def test_resolve_and_local_graph_require_authentication() -> None:
    app.dependency_overrides.pop(require_read, None)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        for path in (f"/api/v1/links/resolve?library_id={LIB}&target=x", f"/api/v1/graph/local?note_id={A}"):
            assert (await c.get(path)).status_code == 401, path
