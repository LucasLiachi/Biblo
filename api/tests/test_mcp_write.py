"""Testes unitários para ferramentas MCP de escrita, atomicidade e guardrails."""

import asyncio
import shutil
import tempfile
import unittest
from pathlib import Path

from app.mcp.dispatcher import McpDispatcher
from app.mcp.protocol import INVALID_PARAMS, McpError
from app.mcp.tools_write import (
    register_write_tools,
    tool_append_note,
    tool_create_atomic_note,
    tool_write_note,
)
from app.services.library_fs import compute_file_etag


class TestMcpWriteTools(unittest.TestCase):
    """Testa escrita segura, atomicidade, concorrência e guardrails."""

    def setUp(self) -> None:
        self.temp_dir = tempfile.mkdtemp(prefix="biblo_test_write_")
        self.root = Path(self.temp_dir)

        # /Principal/
        #   Notas/
        #     Existente.md
        self.lib_main = self.root / "Principal"
        (self.lib_main / "Notas").mkdir(parents=True)

        self.note_existente = self.lib_main / "Notas" / "Existente.md"
        self.initial_content = (
            "# Nota Existente\n\n"
            "## Seção 1\n"
            "Texto da seção 1.\n\n"
            "## Seção 2\n"
            "Texto da seção 2.\n"
        )
        self.note_existente.write_text(self.initial_content, encoding="utf-8")
        self.initial_etag = compute_file_etag(self.note_existente)

    def tearDown(self) -> None:
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_write_note_new(self) -> None:
        res = asyncio.run(
            tool_write_note(
                path="Principal/Notas/Nova.md",
                content="# Nova Nota\nConteúdo fresquinho.\n",
                libraries_root=self.root,
            )
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["path"], "Principal/Notas/Nova.md")
        self.assertTrue(len(res["etag"]) == 64)

        created_file = self.root / "Principal/Notas/Nova.md"
        self.assertTrue(created_file.exists())
        self.assertIn("Conteúdo fresquinho", created_file.read_text(encoding="utf-8"))

    def test_write_note_create_only_conflict(self) -> None:
        with self.assertRaises(McpError) as ctx:
            asyncio.run(
                tool_write_note(
                    path="Principal/Notas/Existente.md",
                    content="# Sobrescrita Proibida\n",
                    create_only=True,
                    libraries_root=self.root,
                )
            )
        self.assertEqual(ctx.exception.code, INVALID_PARAMS)
        self.assertIn("já existe", ctx.exception.message)
        # Garante que o arquivo em disco não foi modificado
        self.assertEqual(self.note_existente.read_text(encoding="utf-8"), self.initial_content)

    def test_write_note_etag_concurrency_success(self) -> None:
        new_content = "# Nota Atualizada\nCom ETag correto.\n"
        res = asyncio.run(
            tool_write_note(
                path="Principal/Notas/Existente.md",
                content=new_content,
                expected_etag=self.initial_etag,
                libraries_root=self.root,
            )
        )
        self.assertEqual(res["status"], "ok")
        self.assertNotEqual(res["etag"], self.initial_etag)
        self.assertEqual(self.note_existente.read_text(encoding="utf-8"), new_content)

    def test_write_note_etag_concurrency_conflict(self) -> None:
        fake_etag = "0" * 64
        with self.assertRaises(McpError) as ctx:
            asyncio.run(
                tool_write_note(
                    path="Principal/Notas/Existente.md",
                    content="# Tentativa de Sobrescrita Cega\n",
                    expected_etag=fake_etag,
                    libraries_root=self.root,
                )
            )
        self.assertIn("Conflito de concorrência", ctx.exception.message)
        # O arquivo em disco DEVE continuar intacto!
        self.assertEqual(self.note_existente.read_text(encoding="utf-8"), self.initial_content)

    def test_write_note_path_traversal_blocked(self) -> None:
        with self.assertRaises(Exception):
            asyncio.run(
                tool_write_note(
                    path="Principal/../../etc/cron.d/malicious.md",
                    content="malware",
                    libraries_root=self.root,
                )
            )
        with self.assertRaises(Exception):
            asyncio.run(
                tool_write_note(
                    path="/etc/passwd.md",
                    content="malware",
                    libraries_root=self.root,
                )
            )

    def test_write_note_disallowed_extension(self) -> None:
        with self.assertRaises(Exception) as ctx:
            asyncio.run(
                tool_write_note(
                    path="Principal/Notas/script.sh",
                    content="#!/bin/bash\necho hack",
                    libraries_root=self.root,
                )
            )
        self.assertTrue(
            "extensão" in str(ctx.exception).lower() or "não permitida" in str(ctx.exception).lower()
        )

    def test_append_note_without_heading(self) -> None:
        addition = "Linha final anexada."
        res = asyncio.run(
            tool_append_note(
                path="Principal/Notas/Existente.md",
                content=addition,
                libraries_root=self.root,
            )
        )
        self.assertEqual(res["status"], "ok")
        content = self.note_existente.read_text(encoding="utf-8")
        self.assertTrue(content.strip().endswith(addition))

    def test_append_note_under_existing_heading(self) -> None:
        addition = "Descoberta importante da Seção 1."
        res = asyncio.run(
            tool_append_note(
                path="Principal/Notas/Existente.md",
                content=addition,
                heading="## Seção 1",
                libraries_root=self.root,
            )
        )
        self.assertEqual(res["status"], "ok")
        content = self.note_existente.read_text(encoding="utf-8")
        self.assertIn(addition, content)
        # Deve ter sido inserido antes da Seção 2
        idx_addition = content.index(addition)
        idx_secao_2 = content.index("## Seção 2")
        self.assertTrue(idx_addition < idx_secao_2)

    def test_append_note_under_new_heading(self) -> None:
        addition = "Item novo da seção 3."
        res = asyncio.run(
            tool_append_note(
                path="Principal/Notas/Existente.md",
                content=addition,
                heading="## Seção 3",
                libraries_root=self.root,
            )
        )
        self.assertEqual(res["status"], "ok")
        content = self.note_existente.read_text(encoding="utf-8")
        self.assertIn("## Seção 3", content)
        self.assertIn(addition, content)

    def test_create_atomic_note(self) -> None:
        res = asyncio.run(
            tool_create_atomic_note(
                library="Principal",
                title="Princípio do Local-First",
                content="Aplicações que priorizam armazenamento local sobre a nuvem.",
                folder="Notas",
                links=["Arquitetura", "Biblo"],
                tags=["conceito", "sdlc"],
                libraries_root=self.root,
            )
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["path"], "Principal/Notas/principio-do-local-first.md")

        created = self.root / "Principal/Notas/principio-do-local-first.md"
        self.assertTrue(created.exists())
        body = created.read_text(encoding="utf-8")
        self.assertIn('title: "Princípio do Local-First"', body)
        self.assertIn('tags: ["conceito", "sdlc"]', body)
        self.assertIn("- [[Arquitetura]]", body)
        self.assertIn("- [[Biblo]]", body)

    def test_create_atomic_note_unique_naming(self) -> None:
        # Cria primeira vez
        asyncio.run(
            tool_create_atomic_note(
                library="Principal",
                title="Mesmo Nome",
                content="Primeira versão",
                libraries_root=self.root,
            )
        )
        # Cria segunda vez com mesmo título
        res2 = asyncio.run(
            tool_create_atomic_note(
                library="Principal",
                title="Mesmo Nome",
                content="Segunda versão",
                libraries_root=self.root,
            )
        )
        self.assertEqual(res2["path"], "Principal/mesmo-nome-2.md")
        self.assertTrue((self.root / "Principal/mesmo-nome-2.md").exists())

    def test_dispatcher_write_integration(self) -> None:
        dispatcher = McpDispatcher()
        register_write_tools(dispatcher, libraries_root=self.root)

        # 1. tools/list inclui as 3 ferramentas de escrita
        list_res = asyncio.run(dispatcher.dispatch({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}))
        assert list_res is not None
        tool_names = [t["name"] for t in list_res["result"]["tools"]]
        self.assertIn("biblo_write_note", tool_names)
        self.assertIn("biblo_append_note", tool_names)
        self.assertIn("biblo_create_atomic_note", tool_names)

        # 2. tools/call biblo_write_note
        call_res = asyncio.run(
            dispatcher.dispatch({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "biblo_write_note",
                    "arguments": {
                        "path": "Principal/Notas/ViaDispatcher.md",
                        "content": "# Escrito via MCP\nFunciona 100%.",
                    },
                },
            })
        )
        assert call_res is not None
        self.assertFalse(call_res["result"]["isError"])
        self.assertIn("Principal/Notas/ViaDispatcher.md", call_res["result"]["content"][0]["text"])


if __name__ == "__main__":
    unittest.main()

