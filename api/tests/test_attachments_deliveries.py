"""Anexos e entregas da API v1 (KB-T05): CA6, CA7 e as ameaças B2, B4, B5, B6 da spec."""

import hashlib
import struct
import uuid
import zlib
from typing import Any

import httpx
import pytest
from test_notes_support import JSON, TOKEN, Env, env_fixture, if_match, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.services import auth

pytestmark = needs_db

MB = 1024 * 1024


def _png() -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)) + chunk(b"IEND", b"")


PDF = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"
HTML = b"<!doctype html><html><body><script>alert(1)</script></body></html>"
SVG = b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'


@pytest.fixture(autouse=True)
def _wire(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "_pool", env.pool)  # os tokens de serviço são conferidos em db.pool()
    auth.reset_limits()


async def _client(env: Env, name: str, scopes: list[str]) -> dict[str, str]:
    res = await env.client.post("/api/v1/clients", json={"name": name, "scopes": scopes}, headers=JSON)
    assert res.status_code == 201, res.text
    return {"Authorization": f"Bearer {res.json()['token']}"}


@pytest.fixture
async def vega(env: Env) -> dict[str, str]:
    return await _client(env, "vegapunk", ["ler", "publicar"])


@pytest.fixture
async def reader(env: Env) -> dict[str, str]:
    return await _client(env, "leitor", ["ler"])


async def _upload(
    env: Env, data: bytes, name: str = "arquivo.bin", headers: dict[str, str] | None = None, **form: str
) -> httpx.Response:
    return await env.client.post(
        "/api/v1/attachments",
        data={"library_id": env.lib, **form},
        files={"file": (name, data, "image/png")},  # o MIME declarado mente de propósito
        headers=TOKEN if headers is None else headers,
    )


def _delivery(env: Env, **over: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "type": "criar",
        "library_id": env.lib,
        "folder_id": None,
        "slug": f"entrega-{uuid.uuid4().hex[:6]}",
        "title": "Resumo de artigo",
        "area": "TEC",
        "subarea": "IA",
        "frontmatter": {"tipo": "permanente", "fontes": ["https://exemplo.org/a"]},
        "body": "# Resumo\n\n<script>alert(1)</script>\n",
        "source": {"url": "https://exemplo.org/a", "title": "Artigo", "kind": "web"},
    }
    body.update(over)
    return body


def _idem(headers: dict[str, str], key: str | None = None) -> dict[str, str]:
    return {**headers, "Idempotency-Key": key or f"item-{uuid.uuid4().hex[:8]}"}


# ── Anexos ───────────────────────────────────────────────────────────────────────────────────────────────────


async def test_upload_png_is_detected_by_content_and_served_inline(env: Env) -> None:
    res = await _upload(env, _png(), "foto.png")
    assert res.status_code == 201, res.text
    meta = res.json()
    assert meta["mime"] == "image/png" and meta["size"] == len(_png()) and meta["sha256"] == hashlib.sha256(_png()).hexdigest()
    assert meta["origin"] == "upload" and meta["library_id"] == env.lib
    got = await env.client.get(f"/api/v1/attachments/{meta['id']}", headers=TOKEN)
    assert got.status_code == 200 and got.json()["id"] == meta["id"]
    content = await env.client.get(f"/api/v1/attachments/{meta['id']}/content", headers=TOKEN)
    assert content.content == _png()
    assert content.headers["content-type"] == "image/png"
    assert content.headers["content-disposition"].startswith("inline")
    assert content.headers["x-content-type-options"] == "nosniff"


async def test_extension_lies_content_wins(env: Env) -> None:
    res = await _upload(env, HTML, "inocente.png")
    assert res.status_code == 201
    assert res.json()["mime"] == "text/html"


@pytest.mark.parametrize(("data", "mime"), [(HTML, "text/html"), (SVG, "image/svg+xml"), (b"texto simples", "text/plain")])
async def test_active_or_unknown_types_never_inline(env: Env, data: bytes, mime: str) -> None:
    meta = (await _upload(env, data, "x.dat")).json()
    assert meta["mime"] == mime
    res = await env.client.get(f"/api/v1/attachments/{meta['id']}/content", headers=TOKEN)
    assert res.headers["content-disposition"].startswith("attachment")
    assert res.headers["x-content-type-options"] == "nosniff"
    assert res.headers["content-security-policy"] == "sandbox"
    assert res.headers["content-type"] == "application/octet-stream" or res.headers["content-type"].startswith(mime)


async def test_pdf_is_inline(env: Env) -> None:
    meta = (await _upload(env, PDF, "a.pdf")).json()
    assert meta["mime"] == "application/pdf"
    res = await env.client.get(f"/api/v1/attachments/{meta['id']}/content", headers=TOKEN)
    assert res.headers["content-disposition"].startswith("inline")


async def test_over_50mb_is_413_and_exactly_50mb_is_accepted(env: Env) -> None:
    big = await _upload(env, b"\x00" * (50 * MB + 1), "grande.bin")
    assert big.status_code == 413
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.attachments") == 0
    ok = await _upload(env, b"\x00" * (50 * MB), "limite.bin")
    assert ok.status_code == 201, ok.text


async def test_dedup_by_sha256_in_library(env: Env) -> None:
    a = await _upload(env, _png(), "um.png")
    b = await _upload(env, _png(), "outro.png")
    assert (a.status_code, b.status_code) == (201, 200)
    assert a.json()["id"] == b.json()["id"]
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.attachments") == 1


async def test_same_name_different_content_does_not_collide(env: Env) -> None:
    a = await _upload(env, b"um", "nota.txt")
    b = await _upload(env, b"dois", "nota.txt")
    assert a.status_code == b.status_code == 201 and a.json()["id"] != b.json()["id"]


async def test_attachment_exposes_folder_id(env: Env) -> None:
    """D3: o cliente distingue anexos de mesmo nome pela pasta; upload pela tela fica na raiz (`null`)."""
    a = await _upload(env, b"um", "foto.txt")
    assert "folder_id" in a.json() and a.json()["folder_id"] is None
    folder = await env.pool.fetchval(
        "INSERT INTO biblo.folders (library_id, name, path) VALUES ($1::uuid, 'recursos', 'recursos') RETURNING id::text",
        a.json()["library_id"],
    )
    await env.pool.execute("UPDATE biblo.attachments SET folder_id = $1::uuid WHERE id = $2::uuid", folder, a.json()["id"])
    got = await env.client.get(f"/api/v1/attachments/{a.json()['id']}", headers=TOKEN)
    assert got.json()["folder_id"] == folder


async def test_upload_links_note_and_rejects_foreign_library(env: Env) -> None:
    note = await env.create_note()
    res = await _upload(env, _png(), "x.png", note_id=note["id"])
    assert res.status_code == 201
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_attachments WHERE note_id = $1", uuid.UUID(note["id"])) == 1
    other = await env.client.post(
        "/api/v1/attachments",
        data={"library_id": env.second_brain, "note_id": note["id"]},
        files={"file": ("y.png", _png() + b"1", "image/png")},
        headers=TOKEN,
    )
    assert other.status_code == 422


async def test_upload_validation(env: Env) -> None:
    assert (await _upload(env, b"", "vazio.txt")).status_code == 422
    assert (await _upload(env, b"x", "../../etc/passwd")).json()["name"] == "passwd"
    assert (
        await env.client.post("/api/v1/attachments", data={"library_id": "nao-uuid"}, files={"file": ("a", b"a")}, headers=TOKEN)
    ).status_code == 422
    missing = await env.client.post(
        "/api/v1/attachments", data={"library_id": str(uuid.uuid4())}, files={"file": ("a", b"a")}, headers=TOKEN
    )
    assert missing.status_code == 404
    assert (await env.client.get(f"/api/v1/attachments/{uuid.uuid4()}", headers=TOKEN)).status_code == 404


async def test_attachment_scopes(env: Env, vega: dict[str, str], reader: dict[str, str]) -> None:
    assert (await _upload(env, _png(), "a.png", headers=vega)).status_code == 201  # publicar envia anexo
    assert (await _upload(env, _png() + b"2", "b.png", headers=reader)).status_code == 403  # ler não escreve
    assert (await _upload(env, _png() + b"3", "c.png", headers={})).status_code == 401
    att = (await _upload(env, _png(), "a.png")).json()
    assert (await env.client.get(f"/api/v1/attachments/{att['id']}", headers=reader)).status_code == 200
    assert (await env.client.get(f"/api/v1/attachments/{att['id']}/content", headers=vega)).status_code == 200  # ler+publicar
    assert (await env.client.get(f"/api/v1/attachments/{att['id']}", headers={})).status_code == 401


# ── Entregas: criar ──────────────────────────────────────────────────────────────────────────────────────────


async def test_deliver_criar_makes_note_with_entrega_revision_by_vegapunk(env: Env, vega: dict[str, str]) -> None:
    payload = _delivery(env)
    res = await env.client.post("/api/v1/deliveries", json=payload, headers=_idem(vega, "item-42"))
    assert res.status_code == 201, res.text
    d = res.json()
    assert d["type"] == "criar" and d["client"] == "vegapunk" and d["idempotency_key"] == "item-42"
    assert d["destination"]["library_id"] == env.lib and d["destination"]["area"] == "TEC" and d["destination"]["subarea"] == "IA"
    assert d["source"] == {"url": "https://exemplo.org/a", "title": "Artigo", "kind": "web"}
    assert d["revision_number"] == 1 and d["previous_revision_id"] is None
    note = (await env.client.get(f"/api/v1/notes/{d['note_id']}", headers=TOKEN)).json()
    assert note["created_by"] == "vegapunk" and note["body"] == payload["body"]  # corpo guardado como texto, intacto
    revs = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()
    assert [(r["type"], r["author"]) for r in revs] == [("entrega", "vegapunk")]
    assert d["revision_id"] == revs[0]["id"]


async def test_idempotency_key_returns_same_delivery_without_duplicating(env: Env, vega: dict[str, str]) -> None:
    h = _idem(vega, "item-7")
    first = await env.client.post("/api/v1/deliveries", json=_delivery(env, slug="unica"), headers=h)
    again = await env.client.post("/api/v1/deliveries", json=_delivery(env, slug="unica"), headers=h)
    assert (first.status_code, again.status_code) == (201, 200)
    assert first.json()["id"] == again.json()["id"]
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.deliveries") == 1
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.notes") == 1


async def test_idempotency_key_is_required_and_validated(env: Env, vega: dict[str, str]) -> None:
    assert (await env.client.post("/api/v1/deliveries", json=_delivery(env), headers=vega)).status_code == 422
    for bad in ("", " ", "com espaco", "x" * 129):
        res = await env.client.post("/api/v1/deliveries", json=_delivery(env), headers={**vega, "Idempotency-Key": bad})
        assert res.status_code == 422, bad


async def test_idempotency_survives_a_concurrent_burst(env: Env, vega: dict[str, str]) -> None:
    import asyncio

    h = _idem(vega, "item-corrida")
    body = _delivery(env, slug="corrida")
    rs = await asyncio.gather(*(env.client.post("/api/v1/deliveries", json=body, headers=h) for _ in range(4)))
    assert sorted(r.status_code for r in rs) == [200, 200, 200, 201]
    assert len({r.json()["id"] for r in rs}) == 1
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.notes") == 1


@pytest.mark.parametrize(
    ("over", "field"),
    [
        ({"area": "XYZ", "subarea": None}, "area"),
        ({"area": "TEC", "subarea": "ZZZ"}, "subarea"),
        ({"area": None, "subarea": None}, "area"),
        ({"area": "TEC", "subarea": None}, "subarea"),
        ({"library_id": None}, "library_id"),
    ],
)
async def test_destination_outside_taxonomy_is_422(env: Env, vega: dict[str, str], over: dict, field: str) -> None:
    res = await env.client.post("/api/v1/deliveries", json=_delivery(env, **over), headers=_idem(vega))
    assert res.status_code == 422, res.text
    assert any(e["loc"][-1] == field for e in res.json()["detail"])
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.notes") == 0


async def test_invalid_or_hostile_input_is_422(env: Env, vega: dict[str, str]) -> None:
    cases = [
        {"frontmatter": {"tipo": {"a": {"b": {"c": {"d": 1}}}}}},  # profundidade
        {"frontmatter": {"__proto__\nx": "1"}},  # chave fora do padrão
        {"frontmatter": {"tipo": ["a"] * 500}},
        {"frontmatter": "texto"},
        {"body": "x" * (2 * MB + 1)},
        {"type": "apagar"},
        {"source": {"url": "javascript:alert(1)"}},
        {"slug": "a/b"},
        {"unknown": 1},
    ]
    for over in cases:
        res = await env.client.post("/api/v1/deliveries", json=_delivery(env, **over), headers=_idem(vega))
        assert res.status_code == 422, over


async def test_delivery_with_attachments_links_them(env: Env, vega: dict[str, str]) -> None:
    att = (await _upload(env, _png(), "x.png")).json()
    res = await env.client.post("/api/v1/deliveries", json=_delivery(env, attachment_ids=[att["id"]]), headers=_idem(vega))
    assert res.status_code == 201, res.text
    n = await env.pool.fetchval(
        "SELECT count(*) FROM biblo.note_attachments WHERE note_id = $1", uuid.UUID(res.json()["note_id"])
    )
    assert n == 1
    bad = await env.client.post(
        "/api/v1/deliveries", json=_delivery(env, attachment_ids=[str(uuid.uuid4())]), headers=_idem(vega)
    )
    assert bad.status_code == 422
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.notes") == 1  # a entrega inválida não deixou nota


async def test_slug_taken_is_409_and_leaves_no_delivery(env: Env, vega: dict[str, str]) -> None:
    await env.create_note(slug="ocupado")
    res = await env.client.post("/api/v1/deliveries", json=_delivery(env, slug="ocupado"), headers=_idem(vega))
    assert res.status_code == 409
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.deliveries") == 0


# ── Entregas: revisar ────────────────────────────────────────────────────────────────────────────────────────


async def _delivered(env: Env, vega: dict[str, str]) -> dict[str, Any]:
    return dict((await env.client.post("/api/v1/deliveries", json=_delivery(env), headers=_idem(vega))).json())


def _revisar(note_id: str, base: int, **over: Any) -> dict[str, Any]:
    body: dict[str, Any] = {"type": "revisar", "note_id": note_id, "base_revision": base, "body": "novo corpo", "title": "Novo"}
    body.update(over)
    return body


async def test_revisar_creates_new_entrega_revision(env: Env, vega: dict[str, str]) -> None:
    first = await _delivered(env, vega)
    res = await env.client.post("/api/v1/deliveries", json=_revisar(first["note_id"], 1), headers=_idem(vega))
    assert res.status_code == 201, res.text
    d = res.json()
    assert d["type"] == "revisar" and d["revision_number"] == 2 and d["previous_revision_id"] == first["revision_id"]
    note = (await env.client.get(f"/api/v1/notes/{first['note_id']}", headers=TOKEN)).json()
    assert note["body"] == "novo corpo" and note["title"] == "Novo" and note["current_revision"] == 2
    revs = (await env.client.get(f"/api/v1/notes/{first['note_id']}/revisions", headers=TOKEN)).json()
    assert sorted((r["number"], r["type"], r["author"]) for r in revs) == [(1, "entrega", "vegapunk"), (2, "entrega", "vegapunk")]
    # desfazer = restaurar a revisão anterior, nada foi sobrescrito
    old = (await env.client.get(f"/api/v1/revisions/{first['revision_id']}", headers=TOKEN)).json()
    assert old["body"].startswith("# Resumo")


async def test_stale_base_revision_is_409_with_current_revision(env: Env, vega: dict[str, str]) -> None:
    first = await _delivered(env, vega)
    edit = await env.client.patch(  # o humano edita antes (B6)
        f"/api/v1/notes/{first['note_id']}", json={"body": "edição humana"}, headers=if_match(1)
    )
    assert edit.status_code == 200
    res = await env.client.post("/api/v1/deliveries", json=_revisar(first["note_id"], 1), headers=_idem(vega))
    assert res.status_code == 409
    current = res.json()["detail"]["current"]
    assert current["number"] == 2 and current["body"] == "edição humana"
    note = (await env.client.get(f"/api/v1/notes/{first['note_id']}", headers=TOKEN)).json()
    assert note["body"] == "edição humana"  # nada sobrescrito
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.deliveries") == 1


async def test_409_is_not_cached_by_idempotency_key(env: Env, vega: dict[str, str]) -> None:
    first = await _delivered(env, vega)
    await env.client.patch(f"/api/v1/notes/{first['note_id']}", json={"body": "humano"}, headers=if_match(1))
    h = _idem(vega, "item-retry")
    assert (await env.client.post("/api/v1/deliveries", json=_revisar(first["note_id"], 1), headers=h)).status_code == 409
    ok = await env.client.post("/api/v1/deliveries", json=_revisar(first["note_id"], 2), headers=h)
    assert ok.status_code == 201


async def test_revisar_validation(env: Env, vega: dict[str, str]) -> None:
    first = await _delivered(env, vega)
    h = _idem(vega)
    missing_base = {"type": "revisar", "note_id": first["note_id"], "body": "x"}
    assert (await env.client.post("/api/v1/deliveries", json=missing_base, headers=h)).status_code == 422
    missing_note = {"type": "revisar", "base_revision": 1, "body": "x"}
    assert (await env.client.post("/api/v1/deliveries", json=missing_note, headers=h)).status_code == 422
    assert (await env.client.post("/api/v1/deliveries", json=_revisar(str(uuid.uuid4()), 1), headers=h)).status_code == 404
    assert (await env.client.post("/api/v1/deliveries", json=_revisar(first["note_id"], 0), headers=h)).status_code == 422
    assert (
        await env.client.post("/api/v1/deliveries", json=_revisar(first["note_id"], 1, area="XYZ"), headers=h)
    ).status_code == 422


async def test_revisar_on_archived_note_is_409(env: Env, vega: dict[str, str]) -> None:
    first = await _delivered(env, vega)
    assert (await env.client.delete(f"/api/v1/notes/{first['note_id']}", headers=if_match(1))).status_code == 200
    res = await env.client.post("/api/v1/deliveries", json=_revisar(first["note_id"], 2), headers=_idem(vega))
    assert res.status_code == 409


# ── Escopos (CA6) e listagem ─────────────────────────────────────────────────────────────────────────────────


async def test_ca6_scope_matrix_on_deliveries(env: Env, vega: dict[str, str], reader: dict[str, str]) -> None:
    writer = await _client(env, "editor", ["escrever"])
    url = "/api/v1/deliveries"
    assert (await env.client.post(url, json=_delivery(env), headers=_idem(reader))).status_code == 403  # ler não entrega
    assert (await env.client.post(url, json=_delivery(env), headers=_idem(writer))).status_code == 403
    assert (await env.client.post(url, json=_delivery(env), headers=_idem({}))).status_code == 401
    assert (await env.client.post(url, json=_delivery(env), headers=_idem(TOKEN))).status_code == 403  # entrega é de produtor
    revoked = await _client(env, "velho", ["publicar"])
    cid = await env.pool.fetchval("SELECT id::text FROM biblo.api_clients WHERE name = 'velho'")
    assert (await env.client.delete(f"/api/v1/clients/{cid}", headers=TOKEN)).status_code in (200, 204)
    assert (await env.client.post(url, json=_delivery(env), headers=_idem(revoked))).status_code == 401
    ok = await env.client.post(url, json=_delivery(env), headers=_idem(vega))
    assert ok.status_code == 201


async def test_publicar_cannot_delete_move_archive_or_touch_folders(env: Env, vega: dict[str, str]) -> None:
    d = await _delivered(env, vega)
    nid = d["note_id"]
    h = {**vega, "Content-Type": "application/json", "If-Match": '"1"'}
    assert (await env.client.delete(f"/api/v1/notes/{nid}", headers=h)).status_code == 403
    assert (await env.client.post(f"/api/v1/notes/{nid}/move", json={"folder_id": None}, headers=h)).status_code == 403
    assert (await env.client.patch(f"/api/v1/notes/{nid}", json={"body": "x"}, headers=h)).status_code == 403
    assert (await env.client.post("/api/v1/folders", json={"library_id": env.lib, "name": "x"}, headers=h)).status_code == 403
    assert (await env.client.post(f"/api/v1/notes/{nid}/restore/{d['revision_id']}", headers=h)).status_code == 403


async def test_list_deliveries_is_human_only(env: Env, vega: dict[str, str], reader: dict[str, str]) -> None:
    d = await _delivered(env, vega)
    res = await env.client.get("/api/v1/deliveries", headers=TOKEN)
    assert res.status_code == 200
    assert [x["id"] for x in res.json()] == [d["id"]]
    assert res.json()[0]["destination"]["library_id"] == env.lib
    filtered = await env.client.get("/api/v1/deliveries", params={"client": "outro"}, headers=TOKEN)
    assert filtered.json() == []
    assert (
        await env.client.get("/api/v1/deliveries", params={"library_id": env.lib, "limit": 1}, headers=TOKEN)
    ).status_code == 200
    assert (await env.client.get("/api/v1/deliveries", headers=vega)).status_code == 403
    assert (await env.client.get("/api/v1/deliveries", headers=reader)).status_code == 403
    assert (await env.client.get("/api/v1/deliveries", headers={})).status_code == 401


async def test_contract_with_vegapunk_client_payload(env: Env, vega: dict[str, str]) -> None:
    """Formato que `Vegapunk/src/vegapunk/sinks/biblo.py` envia (`BibloNote.payload()` + `Idempotency-Key`)."""
    payload = {
        "library_id": env.lib,
        "slug": "nota-do-vegapunk",
        "title": "Do Vegapunk",
        "area": "TEC",
        "subarea": "IA",
        "frontmatter": {"tipo": "permanente"},
        "body": "corpo",
    }
    res = await env.client.post("/api/v1/deliveries", json=payload, headers=_idem(vega, "vp-1"))
    assert res.status_code == 201, res.text
    assert {"id", "note_id", "revision_id", "revision_number", "type"} <= set(res.json())
    # revise(): body, title?, frontmatter? e a revisão-base (o cliente passa a mandá-la no corpo)
    rev = await env.client.post(
        "/api/v1/deliveries",
        json={
            "type": "revisar",
            "note_id": res.json()["note_id"],
            "base_revision": 1,
            "body": "v2",
            "frontmatter": {"tipo": "moc"},
        },
        headers=_idem(vega, "vp-2"),
    )
    assert rev.status_code == 201, rev.text
    stale = await env.client.post(
        "/api/v1/deliveries",
        json={"type": "revisar", "note_id": res.json()["note_id"], "base_revision": 1, "body": "v3"},
        headers=_idem(vega, "vp-3"),
    )
    assert stale.status_code == 409 and stale.json()["detail"]["current"]["number"] == 2


async def test_attachment_list_pages_with_limit_and_offset(env: Env) -> None:
    """Acervo real com mais de 500 anexos: a listagem pagina (padrão 500, como antes; até 2000)."""
    names = [f"pg-{i}.bin" for i in range(5)]
    for n in names:
        assert (await _upload(env, n.encode(), n)).status_code == 201
    url = f"/api/v1/attachments?library_id={env.lib}"
    whole = [a["name"] for a in (await env.client.get(url, headers=TOKEN)).json()]
    assert sorted(whole) == sorted(names)
    pages = []
    for offset in range(0, 5, 2):
        pages += [a["name"] for a in (await env.client.get(f"{url}&limit=2&offset={offset}", headers=TOKEN)).json()]
    assert pages == whole  # mesma ordem, sem repetir nem pular
    assert (await env.client.get(f"{url}&limit=2001", headers=TOKEN)).status_code == 422
