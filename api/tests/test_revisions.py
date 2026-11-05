"""Revisões e opções de salvamento (KB-T03, § 3.3, CA2): tipos, diff, restaurar e compactação de autosave."""

from datetime import UTC, datetime, timedelta

from test_notes_support import TOKEN, Env, env_fixture, if_match, invariants, needs_db, template_db_fixture  # noqa: F401

from app.services import revisions

pytestmark = needs_db


async def _save(env: Env, note_id: str, rev: int, body: str, save: dict[str, str]) -> dict[str, object]:
    res = await env.client.patch(f"/api/v1/notes/{note_id}", json={"body": body, "save": save}, headers=if_match(rev))
    assert res.status_code == 200, res.text
    return dict(res.json())


async def _kinds(env: Env, note_id: str) -> list[tuple[int, str]]:
    revs = (await env.client.get(f"/api/v1/notes/{note_id}/revisions", headers=TOKEN)).json()
    return [(r["number"], r["type"]) for r in revs]


async def test_ca2_each_save_option_creates_its_revision_type(env: Env) -> None:
    note = await env.create_note()
    await _save(env, note["id"], 1, "a", {"type": "autosave"})
    await _save(env, note["id"], 2, "b", {"type": "manual", "message": "ctrl+s"})
    await _save(env, note["id"], 3, "c", {"type": "nomeada", "label": "v1", "message": "marco"})
    revs = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()
    assert [(r["number"], r["type"], r["label"], r["message"]) for r in revs] == [
        (1, "manual", None, None),
        (2, "autosave", None, None),
        (3, "manual", None, "ctrl+s"),
        (4, "nomeada", "v1", "marco"),
    ]
    assert set(revs[0]) == {"id", "note_id", "number", "author", "type", "label", "message", "created_at"}
    await invariants(env.pool)


async def test_named_save_requires_label(env: Env) -> None:
    note = await env.create_note()
    res = await env.client.patch(
        f"/api/v1/notes/{note['id']}", json={"body": "x", "save": {"type": "nomeada"}}, headers=if_match(1)
    )
    assert res.status_code == 422
    assert res.json()["detail"][0]["loc"] == ["body", "save", "label"]
    assert await _kinds(env, note["id"]) == [(1, "manual")]


async def test_get_revision_returns_body_and_frontmatter(env: Env) -> None:
    note = await env.create_note(body="original", frontmatter={"tipo": "rascunho"})
    revs = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()
    res = await env.client.get(f"/api/v1/revisions/{revs[0]['id']}", headers=TOKEN)
    assert res.status_code == 200
    assert res.json()["body"] == "original" and res.json()["frontmatter"] == {"tipo": "rascunho"}
    missing = await env.client.get("/api/v1/revisions/00000000-0000-0000-0000-000000000000", headers=TOKEN)
    assert missing.status_code == 404
    assert (
        await env.client.get("/api/v1/notes/00000000-0000-0000-0000-000000000000/revisions", headers=TOKEN)
    ).status_code == 404


async def test_diff_between_revisions(env: Env) -> None:
    note = await env.create_note(body="a\nb\nc", frontmatter={"tipo": "rascunho", "fontes": []})
    await env.client.patch(
        f"/api/v1/notes/{note['id']}",
        json={"body": "a\nB\nc\nd", "frontmatter": {"tipo": "permanente", "fontes": []}, "save": {"type": "manual"}},
        headers=if_match(1),
    )
    res = await env.client.get(f"/api/v1/notes/{note['id']}/diff", params={"from": 1, "to": 2}, headers=TOKEN)
    assert res.status_code == 200, res.text
    diff = res.json()
    assert (diff["note_id"], diff["from"], diff["to"]) == (note["id"], 1, 2)
    assert diff["lines"] == [
        {"op": "equal", "old_line": 1, "new_line": 1, "text": "a"},
        {"op": "remove", "old_line": 2, "new_line": None, "text": "b"},
        {"op": "add", "old_line": None, "new_line": 2, "text": "B"},
        {"op": "equal", "old_line": 3, "new_line": 3, "text": "c"},
        {"op": "add", "old_line": None, "new_line": 4, "text": "d"},
    ]
    assert diff["frontmatter_changes"] == [{"key": "tipo", "before": "rascunho", "after": "permanente"}]
    missing = await env.client.get(f"/api/v1/notes/{note['id']}/diff", params={"from": 1, "to": 9}, headers=TOKEN)
    assert missing.status_code == 404


async def test_restore_creates_restauracao_and_never_rewrites_history(env: Env) -> None:
    note = await env.create_note(body="v1", frontmatter={"tipo": "rascunho"})
    await _save(env, note["id"], 1, "v2", {"type": "manual"})
    revs = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()
    before = await env.pool.fetch(
        "SELECT id, number, body FROM biblo.note_revisions WHERE note_id = $1 ORDER BY number", note["id"]
    )
    stale = await env.client.post(f"/api/v1/notes/{note['id']}/restore/{revs[0]['id']}", json={}, headers=if_match(1))
    assert stale.status_code == 409
    res = await env.client.post(f"/api/v1/notes/{note['id']}/restore/{revs[0]['id']}", json={}, headers=if_match(2))
    assert res.status_code == 200, res.text
    assert res.json()["body"] == "v1" and res.json()["current_revision"] == 3
    after = await env.pool.fetch(
        "SELECT id, number, body FROM biblo.note_revisions WHERE note_id = $1 ORDER BY number", note["id"]
    )
    assert after[:2] == before
    last = await env.pool.fetchrow(
        "SELECT kind, author, restored_from_id::text AS src FROM biblo.note_revisions WHERE note_id = $1 AND number = 3",
        note["id"],
    )
    assert (last["kind"], last["author"], last["src"]) == ("restauracao", "humano", revs[0]["id"])
    await invariants(env.pool)


async def test_restore_works_on_archived_note_and_keeps_status(env: Env) -> None:
    note = await env.create_note(body="v1")
    first = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()[0]
    await _save(env, note["id"], 1, "v2", {"type": "manual"})
    await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(2))
    res = await env.client.post(f"/api/v1/notes/{note['id']}/restore/{first['id']}", json={}, headers=if_match(3))
    assert res.status_code == 200
    assert res.json()["status"] == "arquivada" and res.json()["body"] == "v1"


async def test_restore_refuses_revision_of_other_note_and_requires_if_match(env: Env) -> None:
    a = await env.create_note()
    b = await env.create_note()
    rev_b = (await env.client.get(f"/api/v1/notes/{b['id']}/revisions", headers=TOKEN)).json()[0]
    assert (
        await env.client.post(f"/api/v1/notes/{a['id']}/restore/{rev_b['id']}", json={}, headers=if_match(1))
    ).status_code == 404
    no_header = await env.client.post(
        f"/api/v1/notes/{a['id']}/restore/{rev_b['id']}", json={}, headers={**TOKEN, "Content-Type": "application/json"}
    )
    assert no_header.status_code == 428


async def _old_revision(env: Env, note_id: str, kind: str, age: timedelta, label: str | None = None) -> int:
    """Grava uma revisão antiga direto no banco (a API sempre carimba now()) e atualiza a nota para ela."""
    async with env.pool.acquire() as conn, conn.transaction():
        number = int(await conn.fetchval("SELECT current_revision + 1 FROM biblo.notes WHERE id = $1 FOR UPDATE", note_id))
        await conn.execute(
            "INSERT INTO biblo.note_revisions (note_id, number, body, content_hash, author, kind, label, created_at)"
            " VALUES ($1, $2, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'humano', $4, $5, now() - $6::interval)",
            note_id,
            number,
            f"corpo {number}",
            kind,
            label,
            age,
        )
        await conn.execute(
            "UPDATE biblo.notes SET current_revision = $2, body = $3,"
            " content_hash = encode(sha256(convert_to($3, 'UTF8')), 'hex')"
            " WHERE id = $1",
            note_id,
            number,
            f"corpo {number}",
        )
    return number


async def test_ca2_compaction_merges_old_autosaves_between_non_autosaves(env: Env) -> None:
    note = await env.create_note()  # 1 manual
    day = timedelta(hours=30)
    for _ in range(3):
        await _old_revision(env, note["id"], "autosave", day)  # 2, 3, 4
    await _old_revision(env, note["id"], "nomeada", day, label="marco")  # 5
    await _old_revision(env, note["id"], "autosave", day)  # 6
    await _old_revision(env, note["id"], "autosave", timedelta(minutes=5))  # 7 (recente)
    # salvar manual chama a compactação
    await _save(env, note["id"], 7, "final", {"type": "manual"})  # 8
    assert await _kinds(env, note["id"]) == [
        (1, "manual"),
        (4, "autosave"),
        (5, "nomeada"),
        (6, "autosave"),
        (7, "autosave"),
        (8, "manual"),
    ]
    await invariants(env.pool)


async def test_compaction_skips_autosaves_referenced_by_restore_and_open_runs(env: Env) -> None:
    note = await env.create_note()  # 1
    day = timedelta(hours=30)
    a2 = await _old_revision(env, note["id"], "autosave", day)
    await _old_revision(env, note["id"], "autosave", day)  # 3
    await _old_revision(env, note["id"], "autosave", day)  # 4
    rev2 = str(await env.pool.fetchval("SELECT id FROM biblo.note_revisions WHERE note_id = $1 AND number = $2", note["id"], a2))
    res = await env.client.post(f"/api/v1/notes/{note['id']}/restore/{rev2}", json={}, headers=if_match(4))  # 5 restauracao
    assert res.status_code == 200
    # 2 é referenciado por restored_from_id: fica; 3 some; 4 é o último da sequência: fica
    assert await _kinds(env, note["id"]) == [(1, "manual"), (2, "autosave"), (4, "autosave"), (5, "restauracao")]
    # sequência aberta (sem não-autosave depois) não é compactada
    await _old_revision(env, note["id"], "autosave", day)  # 6
    await _old_revision(env, note["id"], "autosave", day)  # 7
    async with env.pool.acquire() as conn, conn.transaction():
        assert await revisions.compact_autosaves(conn, note["id"]) == 0
    assert [n for n, _ in await _kinds(env, note["id"])] == [1, 2, 4, 5, 6, 7]


async def test_compaction_never_touches_manual_or_named(env: Env) -> None:
    note = await env.create_note()
    day = timedelta(days=3)
    for kind, label in (("manual", None), ("nomeada", "a"), ("manual", None), ("nomeada", "b")):
        await _old_revision(env, note["id"], kind, day, label=label)
    async with env.pool.acquire() as conn, conn.transaction():
        removed = await revisions.compact_autosaves(conn, note["id"], now=datetime.now(UTC) + timedelta(days=10))
    assert removed == 0
    assert await _kinds(env, note["id"]) == [(1, "manual"), (2, "manual"), (3, "nomeada"), (4, "manual"), (5, "nomeada")]


async def test_compaction_respects_24h_window(env: Env) -> None:
    note = await env.create_note()
    for _ in range(3):
        await _save(env, note["id"], (await _kinds(env, note["id"]))[-1][0], "x", {"type": "autosave"})
    await _save(env, note["id"], 4, "y", {"type": "manual"})  # recentes: nada some
    assert len(await _kinds(env, note["id"])) == 5
    async with env.pool.acquire() as conn, conn.transaction():
        removed = await revisions.compact_autosaves(conn, note["id"], now=datetime.now(UTC) + timedelta(hours=25))
    assert removed == 2
    assert await _kinds(env, note["id"]) == [(1, "manual"), (4, "autosave"), (5, "manual")]
    await invariants(env.pool)


async def test_revision_type_lets_client_find_last_non_autosave(env: Env) -> None:
    """'Descartar alterações' é do cliente (lastNonAutosave): a API só precisa expor `type` em ordem de número."""
    note = await env.create_note()
    await _save(env, note["id"], 1, "m", {"type": "manual"})
    await _save(env, note["id"], 2, "a", {"type": "autosave"})
    revs = (await env.client.get(f"/api/v1/notes/{note['id']}/revisions", headers=TOKEN)).json()
    last = next(r for r in sorted(revs, key=lambda r: -r["number"]) if r["type"] != "autosave")
    assert last["number"] == 2


async def test_compaction_query_uses_indexes_not_a_full_scan(env: Env) -> None:
    """Ressalva da revisão: a compactação roda a cada salvar e não pode varrer todas as revisões do banco."""
    async with env.pool.acquire() as conn, conn.transaction():
        await conn.execute(
            "INSERT INTO biblo.notes (id, library_id, slug, title, body, content_hash)"
            " SELECT gen_random_uuid(), $1::uuid, 'n' || g, 'N' || g, '', repeat('0', 64) FROM generate_series(1, 400) g",
            env.lib,
        )
        await conn.execute(
            "INSERT INTO biblo.note_revisions (note_id, number, body, content_hash, author, kind)"
            " SELECT n.id, g, '', repeat('0', 64), 'humano', CASE WHEN g % 5 = 0 THEN 'manual' ELSE 'autosave' END"
            " FROM biblo.notes n, generate_series(1, 50) g WHERE n.library_id = $1::uuid",
            env.lib,
        )
        await conn.execute(
            "INSERT INTO biblo.note_revisions (note_id, number, body, content_hash, author, kind, restored_from_id)"
            " SELECT r.note_id, 51, '', repeat('0', 64), 'humano', 'restauracao', r.id FROM biblo.note_revisions r"
            " WHERE r.number = 2"
        )
        await conn.execute("UPDATE biblo.notes SET current_revision = 51 WHERE library_id = $1::uuid", env.lib)
    await env.pool.execute("ANALYZE biblo.note_revisions; ANALYZE biblo.notes; ANALYZE biblo.deliveries")
    note_id = await env.pool.fetchval("SELECT id FROM biblo.notes WHERE library_id = $1::uuid LIMIT 1", env.lib)
    plan = "\n".join(r[0] for r in await env.pool.fetch("EXPLAIN " + revisions.COMPACTION_SQL, note_id))
    assert "Seq Scan on note_revisions" not in plan, plan  # sem a 0003 a subconsulta cai em Seq Scan (mutação conferida)
    assert "idx_note_revisions_restored_from" in plan, plan
    # restauração e entrega só apontam para revisões da própria nota: as subconsultas ficam presas a ela
    assert "x.note_id = r.note_id" in revisions.COMPACTION_SQL and "d.note_id = r.note_id" in revisions.COMPACTION_SQL
    assert await env.pool.fetchval("SELECT count(*) FROM biblo.note_revisions") > 20000
