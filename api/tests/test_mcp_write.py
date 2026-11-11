"""Escrita via MCP está desligada (KB-T06): as ferramentas respondem com a orientação, sem tocar em nada."""

import asyncio
import unittest

from app.mcp.stdio_server import create_configured_dispatcher
from app.mcp.tools_write import DISABLED_MESSAGE

WRITE_TOOLS = ("biblo_write_note", "biblo_append_note", "biblo_create_atomic_note")


class TestMcpWriteDisabled(unittest.TestCase):
    def test_tools_are_listed_as_disabled(self) -> None:
        res = asyncio.run(create_configured_dispatcher().dispatch({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}))
        assert res is not None
        tools = {t["name"]: t for t in res["result"]["tools"]}
        for name in WRITE_TOOLS:
            self.assertTrue(tools[name]["description"].startswith("[DESLIGADA]"))

    def test_calls_return_the_guidance_as_tool_error(self) -> None:
        for name in WRITE_TOOLS:
            msg = {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": name, "arguments": {"path": "x.md", "content": "oi"}},
            }
            res = asyncio.run(create_configured_dispatcher().dispatch(msg))
            assert res is not None
            self.assertTrue(res["result"]["isError"])
            self.assertIn(DISABLED_MESSAGE, res["result"]["content"][0]["text"])
