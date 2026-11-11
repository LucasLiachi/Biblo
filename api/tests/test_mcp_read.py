"""MCP lendo do banco (KB-T06): listar, ler, buscar e contexto, por protocolo JSON-RPC e pelas funções."""

import json
from collections.abc import Iterator
from typing import Any

import pytest
from test_notes_support import Env, env_fixture, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.mcp.protocol import INVALID_PARAMS, McpError
from app.mcp.resources import parse_biblo_uri, read_resource_handler
from app.mcp.stdio_server import create_configured_dispatcher
from app.mcp.tools_read import tool_get_context, tool_read_note
from app.services.indexer import Indexer, set_indexer

pytestmark = needs_db


@pytest.fixture(name="mcp")
async def mcp_fixture(env: Env, monkeypatch: pytest.MonkeyPatch) -> Iterator[Indexer]:
    monkeypatch.setattr(db, "_pool", env.pool)
    ix = Indexer(env.pool)
    ix.debounce = 0
    set_indexer(ix)
    yield ix
    set_indexer(None)


async def call(name: str, **arguments: Any) -> dict[str, Any]:
    msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
    res = await create_configured_dispatcher().dispatch(msg)
    assert res is not None and "result" in res, res
    return dict(res["result"])


def payload(result: dict[str, Any]) -> Any:
    assert result["isError"] is False, result
    return json.loads(result["content"][0]["text"])


async def test_list_read_and_search_return_notes_from_the_database(env: Env, mcp: Indexer) -> None:
    body = "# Rede\nO roteador fica na sala.\n"
    note = await env.create_note(slug="gateway", title="Gateway", body=body, frontmatter={"tags": ["infra"]})
    await mcp.flush()

    tools = await create_configured_dispatcher().dispatch({"jsonrpc": "2.0", "id": 0, "method": "tools/list"})
    assert {"biblo_list_notes", "biblo_read_note", "biblo_search"} <= {t["name"] for t in tools["result"]["tools"]}  # type: ignore[index]

    listed = payload(await call("biblo_list_notes", library="rascunhos"))
    assert listed["total"] == 1 and listed["items"][0]["id"] == note["id"] and listed["items"][0]["tags"] == ["infra"]
    assert payload(await call("biblo_list_libraries"))[0]["slug"] in {"rascunhos", "second-brain"}

    read = payload(await call("biblo_read_note", note_id=note["id"]))
    assert read["title"] == "Gateway" and read["content"].startswith("# Rede") and read["etag"] == '"1"'

    found = payload(await call("biblo_search", query="ROTEADOR"))
    assert [r["id"] for r in found["results"]] == [note["id"]] and "roteador" in found["results"][0]["snippet"]


async def test_search_skips_archived_notes_and_validates_input(env: Env, mcp: Indexer) -> None:
    note = await env.create_note(body="zeppelin")
    await mcp.flush()
    await env.pool.execute("UPDATE biblo.notes SET status = 'arquivada', archived_at = now() WHERE id = $1::uuid", note["id"])
    await mcp.reconcile()
    assert payload(await call("biblo_search", query="zeppelin"))["results"] == []
    assert (await call("biblo_search", query="  "))["isError"] is True
    assert (await call("biblo_read_note", note_id="nao-e-uuid"))["isError"] is True
    missing = await call("biblo_read_note", note_id="00000000-0000-0000-0000-000000000000")
    assert missing["isError"] is True and "não encontrada" in missing["content"][0]["text"]


async def test_resource_and_context_read_from_the_database(env: Env, mcp: Indexer) -> None:
    a = await env.create_note(slug="a", title="A", body="vai para [[b]]")
    b = await env.create_note(slug="b", title="B", body="corpo de b")
    await mcp.flush()
    assert parse_biblo_uri(f"biblo://notes/{b['id']}") == b["id"]
    with pytest.raises(McpError) as err:
        parse_biblo_uri("biblo://Principal/x.md")
    assert err.value.code == INVALID_PARAMS
    assert await read_resource_handler(f"biblo://notes/{b['id']}") == "corpo de b"
    ctx = await tool_get_context(b["id"])
    assert [x["id"] for x in ctx["backlinks"]] == [a["id"]] and ctx["doc"]["title"] == "B"
    assert {n["id"] for n in ctx["graph"]["nodes"]} == {a["id"], b["id"]}
    assert (await tool_read_note(a["id"]))["revision"] == 1
