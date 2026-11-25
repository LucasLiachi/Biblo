"""Ferramentas de exploração do MCP (spec FEAT_BIBLO_MCP_FERRAMENTAS_DE_LEITURA): catálogo, leitura pelo nome,
relacionadas, conferências e histórico. Só leitura."""

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from test_notes_support import JSON, Env, env_fixture, if_match, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.mcp import tools_explore
from app.mcp.stdio_server import create_configured_dispatcher
from app.services.indexer import Indexer, set_indexer

pytestmark = needs_db

NEW_TOOLS = {
    "biblo_catalog",
    "biblo_read_note_by_name",
    "biblo_related",
    "biblo_validate_markdown",
    "biblo_validate_links",
    "biblo_note_history",
    "biblo_read_revision",
}


@pytest.fixture(name="mcp")
async def mcp_fixture(env: Env, monkeypatch: pytest.MonkeyPatch) -> Iterator[Indexer]:
    monkeypatch.setattr(db, "_pool", env.pool)
    ix = Indexer(env.pool)
    ix.debounce = 0
    set_indexer(ix)
    yield ix
    set_indexer(None)


async def call(tool: str, **arguments: Any) -> dict[str, Any]:
    msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}
    res = await create_configured_dispatcher().dispatch(msg)
    assert res is not None and "result" in res, res
    return dict(res["result"])


def ok(result: dict[str, Any]) -> Any:
    assert result["isError"] is False, result
    return json.loads(result["content"][0]["text"])


def err(result: dict[str, Any]) -> str:
    assert result["isError"] is True, result
    return str(result["content"][0]["text"])


async def test_existing_tools_are_unchanged_and_new_ones_are_strict() -> None:
    """Snapshot das 8 ferramentas anteriores (nome, descrição, inputSchema), gravado do `main` antes desta spec."""
    before = json.loads((Path(__file__).parent / "fixtures" / "mcp_tools_antes.json").read_text(encoding="utf-8"))
    now = create_configured_dispatcher()
    assert {k: now.tools[k] for k in before} == before
    assert set(now.tools) - set(before) == NEW_TOOLS
    for name in NEW_TOOLS:
        assert now.tools[name]["inputSchema"]["additionalProperties"] is False


async def test_unknown_library_or_note_is_an_actionable_error(env: Env, mcp: Indexer) -> None:
    missing = "00000000-0000-0000-0000-000000000000"
    assert "não encontrada" in err(await call("biblo_catalog", library="nao-existe"))
    assert "não encontrada" in err(await call("biblo_validate_links", library="nao-existe"))
    assert "não encontrada" in err(await call("biblo_related", note_id=missing))
    assert "não é um id" in err(await call("biblo_related", note_id="x"))
    note = await env.create_note()
    for bad in (0, -5, True, "1"):
        assert "a partir de 1" in err(await call("biblo_read_revision", note_id=note["id"], number=bad))
    assert "a partir de 1" in err(await call("biblo_read_revision", note_id=note["id"], number=1, compare_to=0))


async def test_catalog_counts_and_titles(env: Env, mcp: Indexer) -> None:
    folder = await env.client.post(
        "/api/v1/folders", json={"library_id": env.lib, "parent_id": None, "name": "ideias"}, headers=JSON
    )
    await env.create_note(title="Na raiz")
    await env.create_note(title="Na pasta", folder_id=folder.json()["id"])
    cat = ok(await call("biblo_catalog", library="rascunhos"))
    lib = cat["libraries"][0]
    assert cat["truncated"] is False and lib["slug"] == "rascunhos"
    assert lib["counts"] == {"notes": 2, "folders": 1, "attachments": 0}
    assert lib["tree"]["notes"] == ["Na raiz"]
    assert lib["tree"]["folders"] == [{"path": "ideias", "notes": ["Na pasta"], "folders": []}]


async def test_catalog_over_the_cap_keeps_only_counts(env: Env, mcp: Indexer, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tools_explore, "CATALOG_MAX_TITLES", 1)
    await env.create_note(title="Um")
    await env.create_note(title="Dois")
    cat = ok(await call("biblo_catalog", library="rascunhos"))
    assert cat["truncated"] is True and cat["libraries"][0]["tree"]["note_count"] == 2
    assert "Um" not in json.dumps(cat)


async def test_read_note_by_name_unique_ambiguous_and_missing(env: Env, mcp: Indexer) -> None:
    gw = await env.create_note(slug="gateway", title="Gateway", body="# Rede\nroteador na sala\n")
    await mcp.flush()
    for name in ("Gateway", "gateway", "[[gateway|o gw]]", "[[gateway#Rede]]"):
        assert ok(await call("biblo_read_note_by_name", name=name))["id"] == gw["id"]
    other = await env.create_note(slug="outro-gateway", title="gateway")
    message = err(await call("biblo_read_note_by_name", name="Gateway"))
    assert "mais de uma nota" in message and gw["id"] in message and other["id"] in message
    missing = err(await call("biblo_read_note_by_name", name="roteador"))
    assert "Nenhuma nota" in missing and gw["id"] in missing  # sugestão pela busca textual
    hostile = err(await call("biblo_read_note_by_name", name="x'; DROP TABLE biblo.notes; --"))
    assert "Nenhuma nota" in hostile
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.notes") == 2  # nada apagado


async def test_related_excludes_self_and_linked_notes(env: Env, mcp: Indexer) -> None:
    await env.create_note(slug="citada", title="Kubernetes citada", body="kubernetes cluster citada\n")
    alvo = await env.create_note(slug="alvo", title="Kubernetes", body="kubernetes cluster [[citada]]\n")
    ligada = await env.create_note(slug="ligada", title="Pods", body="kubernetes pods [[alvo]]\n")
    parecida = await env.create_note(slug="parecida", title="Kubernetes na prática", body="kubernetes cluster deploy\n")
    await mcp.flush()
    rel = ok(await call("biblo_related", note_id=alvo["id"]))
    citada_id = rel["outgoing"][0]["note_id"]
    assert [o["target"] for o in rel["outgoing"]] == ["citada"] and citada_id
    assert [b["id"] for b in rel["backlinks"]] == [ligada["id"]]
    similar = [s["id"] for s in rel["similar"]]
    assert parecida["id"] in similar
    assert not {alvo["id"], ligada["id"], citada_id} & set(similar)


async def test_validate_markdown_draft_reports_without_writing(env: Env, mcp: Indexer) -> None:
    await env.create_note(slug="existe", title="Existe")
    draft = "---\nsem dois pontos\n---\n# Rascunho\n[[existe]] [[nao-existe]] ![x](assets/foto.png) ![[planta.png]]\n"
    before = await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions")
    res = ok(await call("biblo_validate_markdown", content=draft, library="rascunhos"))
    assert res["ok"] is False and res["broken_links"] == ["nao-existe"]
    assert sorted(res["missing_images"]) == ["foto.png", "planta.png"]
    assert res["frontmatter_errors"] and res["frontmatter_errors"][0]["loc"] == ["frontmatter"]
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions") == before
    clean = ok(await call("biblo_validate_markdown", content="# Ok\n[[existe]]\n", library="rascunhos"))
    assert clean["ok"] is True
    assert "não os dois" in err(await call("biblo_validate_markdown", content="x", note_id="y"))
    assert "library" in err(await call("biblo_validate_markdown", content="x"))
    too_big = "x" * (tools_explore.CONTENT_MAX_CHARS + 1)
    assert "200000" in err(await call("biblo_validate_markdown", content=too_big, library="rascunhos"))


async def test_validate_markdown_applies_the_contract_of_second_brain(env: Env, mcp: Indexer) -> None:
    draft = "---\ntipo: inventado\n---\n# Nota\n"
    res = ok(await call("biblo_validate_markdown", content=draft, library="second-brain"))
    locs = {tuple(e["loc"]) for e in res["frontmatter_errors"]}
    assert ("frontmatter", "tipo") in locs and ("frontmatter", "fontes") in locs


async def test_validate_links_paginates(env: Env, mcp: Indexer) -> None:
    for i in range(45):
        await env.create_note(slug=f"n{i:02d}", title=f"N{i:02d}", body=f"[[quebrado-{i}]]\n")
    first = ok(await call("biblo_validate_links", library="rascunhos"))
    assert first["total"] == 45 and first["checked"] == 40 and len(first["items"]) == 40
    assert ok(await call("biblo_validate_links", library="rascunhos", limit=500))["limit"] == 100
    second = ok(await call("biblo_validate_links", library="rascunhos", offset=40))
    assert second["checked"] == 5 and second["items"][0]["broken_links"] == ["quebrado-40"]


async def test_history_and_revision_diff_match_the_api(env: Env, mcp: Indexer) -> None:
    note = await env.create_note(body="um\n")
    for rev, body in ((1, "um\ndois\n"), (2, "um\ndois\ntres\n")):
        res = await env.client.patch(f"/api/v1/notes/{note['id']}", json={"body": body}, headers=if_match(rev))
        assert res.status_code == 200, res.text
    hist = ok(await call("biblo_note_history", note_id=note["id"]))
    assert [r["number"] for r in hist["revisions"]] == [1, 2, 3] and "body" not in hist["revisions"][0]
    rev = ok(await call("biblo_read_revision", note_id=note["id"], number=1, compare_to=3))
    assert rev["revision"]["body"] == "um\n"
    api = await env.client.get(f"/api/v1/notes/{note['id']}/diff?from=1&to=3", headers=if_match(3))
    assert json.loads(json.dumps(rev["diff"], default=str)) == api.json()
    assert "não encontrada" in err(await call("biblo_read_revision", note_id=note["id"], number=9))
    assert "não encontrada" in err(await call("biblo_note_history", note_id="00000000-0000-0000-0000-000000000000"))


async def test_new_tools_never_write(env: Env, mcp: Indexer) -> None:
    note = await env.create_note(slug="base", title="Base", body="[[x]]\n")
    await mcp.flush()

    async def snapshot() -> tuple[Any, ...]:
        return (
            await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions"),
            await env.pool.fetchval("SELECT max(updated_at) FROM biblo.notes"),
            await env.pool.fetchval("SELECT count(*) FROM biblo.note_links"),
            await env.pool.fetchval("SELECT count(*) FROM biblo.audit_log"),
        )

    before = await snapshot()
    for tool, args in (
        ("biblo_catalog", {}),
        ("biblo_read_note_by_name", {"name": "Base"}),
        ("biblo_related", {"note_id": note["id"]}),
        ("biblo_validate_markdown", {"note_id": note["id"]}),
        ("biblo_validate_links", {"library": "rascunhos"}),
        ("biblo_note_history", {"note_id": note["id"]}),
        ("biblo_read_revision", {"note_id": note["id"], "number": 1}),
    ):
        ok(await call(tool, **args))
    assert await snapshot() == before
