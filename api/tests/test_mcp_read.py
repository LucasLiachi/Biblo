"""Testes unitários para ferramentas MCP de leitura e recursos biblo://."""

import asyncio
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from app.mcp.dispatcher import McpDispatcher
from app.mcp.protocol import INVALID_PARAMS
from app.mcp.resources import read_resource_handler
from app.mcp.tools_read import (
    register_read_tools,
    tool_get_context,
    tool_list_libraries,
    tool_read_note,
    tool_search,
    tool_tree,
)


class TestMcpReadTools(unittest.TestCase):
    """Testa leitura, busca e navegação no acervo via ferramentas MCP."""

    def setUp(self) -> None:
        self.temp_dir = tempfile.mkdtemp(prefix="biblo_test_mcp_")
        self.root = Path(self.temp_dir)

        # Cria estrutura de teste:
        # /Principal/
        #   Notas/
        #     Intro.md
        #     Arquitetura.md
        #   .oculto/
        #     segredo.md
        # /Secundaria/
        #   Geral.md
        self.lib_main = self.root / "Principal"
        self.lib_sec = self.root / "Secundaria"
        (self.lib_main / "Notas").mkdir(parents=True)
        (self.lib_main / ".oculto").mkdir(parents=True)
        self.lib_sec.mkdir(parents=True)

        self.note_intro = self.lib_main / "Notas" / "Intro.md"
        self.note_intro.write_text(
            "# Introdução ao Biblo\n\nEste é o guia inicial. Veja [[Arquitetura]] para detalhes técnicos.\n",
            encoding="utf-8",
        )

        self.note_arch = self.lib_main / "Notas" / "Arquitetura.md"
        self.note_arch.write_text(
            "# Arquitetura do Sistema\n\nBaseado em FastAPI e MCP. Conecta com [[Intro]].\n",
            encoding="utf-8",
        )

        self.hidden_file = self.lib_main / ".oculto" / "segredo.md"
        self.hidden_file.write_text("Não deve aparecer", encoding="utf-8")

        self.note_sec = self.lib_sec / "Geral.md"
        self.note_sec.write_text("# Geral\nNota secundária", encoding="utf-8")

    def tearDown(self) -> None:
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_tool_list_libraries(self) -> None:
        libs = asyncio.run(tool_list_libraries(self.root))
        lib_names = [lib["name"] for lib in libs]
        self.assertEqual(sorted(lib_names), ["Principal", "Secundaria"])

    def test_tool_tree(self) -> None:
        entries = asyncio.run(tool_tree("Principal", libraries_root=self.root))
        paths = [e["path"] for e in entries]
        self.assertIn("Principal/Notas", paths)
        self.assertIn("Principal/Notas/Intro.md", paths)
        self.assertIn("Principal/Notas/Arquitetura.md", paths)
        # Itens ocultos não devem constar
        self.assertNotIn("Principal/.oculto", paths)
        self.assertNotIn("Principal/.oculto/segredo.md", paths)

    def test_tool_read_note_valid(self) -> None:
        res = asyncio.run(tool_read_note("Principal/Notas/Intro.md", libraries_root=self.root))
        self.assertEqual(res["path"], "Principal/Notas/Intro.md")
        self.assertEqual(res["title"], "Introdução ao Biblo")
        self.assertEqual(res["kind"], "markdown")
        self.assertTrue(len(res["etag"]) == 64)
        self.assertIn("Este é o guia inicial", res["content"])

    def test_tool_read_note_path_traversal_blocked(self) -> None:
        with self.assertRaises(Exception) as ctx:
            asyncio.run(tool_read_note("Principal/../../etc/passwd", libraries_root=self.root))
        err_msg = str(ctx.exception).lower()
        self.assertTrue("traversal" in err_msg or "não são permitidas" in err_msg or "relativa" in err_msg)

        with self.assertRaises(Exception):
            asyncio.run(tool_read_note("/etc/passwd", libraries_root=self.root))

        with self.assertRaises(Exception):
            asyncio.run(tool_read_note("Principal/Notas/\0segredo.md", libraries_root=self.root))

    def test_tool_search_fallback(self) -> None:
        res = asyncio.run(tool_search("Arquitetura", libraries_root=self.root))
        self.assertEqual(res["mode"], "fallback_text")
        results = res["results"]
        self.assertTrue(len(results) >= 1)
        hit_paths = [h["path"] for h in results]
        # Tanto Intro (que cita [[Arquitetura]]) quanto Arquitetura.md devem casar
        self.assertTrue(any("Arquitetura.md" in p for p in hit_paths))

    def test_tool_get_context(self) -> None:
        ctx = asyncio.run(tool_get_context("Principal/Notas/Intro.md", libraries_root=self.root))
        self.assertEqual(ctx["doc"]["title"], "Introdução ao Biblo")
        outgoing_targets = [o["target"] for o in ctx["outgoing"]]
        self.assertIn("arquitetura", outgoing_targets)
        graph_nodes = [n["id"] for n in ctx["graph"]["nodes"]]
        self.assertIn("Principal/Notas/Intro.md", graph_nodes)
        self.assertIn("arquitetura", graph_nodes)

    def test_dispatcher_read_integration(self) -> None:
        dispatcher = McpDispatcher()
        register_read_tools(dispatcher, libraries_root=self.root)

        # 1. tools/list inclui as 5 ferramentas de leitura
        res = asyncio.run(dispatcher.dispatch({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}))
        assert res is not None
        tool_names = [t["name"] for t in res["result"]["tools"]]
        self.assertIn("biblo_list_libraries", tool_names)
        self.assertIn("biblo_tree", tool_names)
        self.assertIn("biblo_read_note", tool_names)
        self.assertIn("biblo_search", tool_names)
        self.assertIn("biblo_get_context", tool_names)

        # 2. tools/call biblo_read_note
        call_res = asyncio.run(
            dispatcher.dispatch({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "biblo_read_note", "arguments": {"path": "Principal/Notas/Intro.md"}},
            })
        )
        assert call_res is not None
        self.assertFalse(call_res["result"]["isError"])
        self.assertIn("Introdução ao Biblo", call_res["result"]["content"][0]["text"])

    def test_resource_read(self) -> None:
        dispatcher = McpDispatcher()
        dispatcher.register_resource(
            uri_template="biblo://{library}/{path}",
            name="Documento Biblo",
            description="Leitura de nota via URI biblo://",
            mime_type="text/markdown",
            handler=lambda uri: read_resource_handler(uri, libraries_root=self.root),
        )

        res = asyncio.run(
            dispatcher.dispatch({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "resources/read",
                "params": {"uri": "biblo://Principal/Notas/Intro.md"},
            })
        )
        assert res is not None
        self.assertNotIn("error", res)
        contents = res["result"]["contents"]
        self.assertEqual(len(contents), 1)
        self.assertEqual(contents[0]["uri"], "biblo://Principal/Notas/Intro.md")
        self.assertIn("Este é o guia inicial", contents[0]["text"])


if __name__ == "__main__":
    unittest.main()
