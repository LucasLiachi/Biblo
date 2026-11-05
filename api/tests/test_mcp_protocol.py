"""Testes unitários para o core do protocolo MCP e Dispatcher JSON-RPC 2.0."""

import asyncio
import json
import unittest

from app.mcp.dispatcher import McpDispatcher
from app.mcp.protocol import (
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    MCP_PROTOCOL_VERSION,
    METHOD_NOT_FOUND,
    PARSE_ERROR,
    SERVER_NAME,
    SERVER_VERSION,
    McpError,
    format_tool_result,
    make_error,
    make_response,
)


class TestMcpProtocol(unittest.TestCase):
    """Valida funções auxiliares de mensagem do protocolo."""

    def test_make_response(self) -> None:
        res = make_response(1, {"status": "ok"})
        self.assertEqual(res["jsonrpc"], "2.0")
        self.assertEqual(res["id"], 1)
        self.assertEqual(res["result"], {"status": "ok"})
        self.assertNotIn("error", res)

    def test_make_error(self) -> None:
        err = make_error(2, METHOD_NOT_FOUND, "Method not found", data={"detail": "foo"})
        self.assertEqual(err["jsonrpc"], "2.0")
        self.assertEqual(err["id"], 2)
        self.assertEqual(err["error"]["code"], METHOD_NOT_FOUND)
        self.assertEqual(err["error"]["message"], "Method not found")
        self.assertEqual(err["error"]["data"], {"detail": "foo"})

    def test_format_tool_result(self) -> None:
        ok_res = format_tool_result("hello world")
        self.assertFalse(ok_res["isError"])
        self.assertEqual(ok_res["content"], [{"type": "text", "text": "hello world"}])

        err_res = format_tool_result("failed", is_error=True)
        self.assertTrue(err_res["isError"])
        self.assertEqual(err_res["content"], [{"type": "text", "text": "failed"}])


class TestMcpDispatcher(unittest.TestCase):
    """Valida o ciclo de vida e roteamento de mensagens do McpDispatcher."""

    def setUp(self) -> None:
        self.dispatcher = McpDispatcher()

    def test_initialize(self) -> None:
        msg = {
            "jsonrpc": "2.0",
            "id": "req-1",
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "clientInfo": {"name": "test-client", "version": "1.0"},
            },
        }
        res = asyncio.run(self.dispatcher.dispatch(msg))
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res["id"], "req-1")
        result = res.get("result", {})
        self.assertEqual(result["protocolVersion"], MCP_PROTOCOL_VERSION)
        self.assertEqual(result["serverInfo"]["name"], SERVER_NAME)
        self.assertEqual(result["serverInfo"]["version"], SERVER_VERSION)
        self.assertIn("tools", result["capabilities"])
        self.assertIn("resources", result["capabilities"])
        self.assertIn("prompts", result["capabilities"])

    def test_notifications_initialized(self) -> None:
        # Notificação JSON-RPC não tem "id" e deve retornar None sem gerar resposta
        msg = {
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {},
        }
        res = asyncio.run(self.dispatcher.dispatch(msg))
        self.assertIsNone(res)

    def test_ping(self) -> None:
        msg = {
            "jsonrpc": "2.0",
            "id": 42,
            "method": "ping",
        }
        res = asyncio.run(self.dispatcher.dispatch(msg))
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res["id"], 42)
        self.assertEqual(res["result"], {})

    def test_parse_error(self) -> None:
        raw = "{ invalid json"
        res = asyncio.run(self.dispatcher.dispatch(raw))
        self.assertIsNotNone(res)
        assert res is not None
        self.assertIsNone(res["id"])
        self.assertEqual(res["error"]["code"], PARSE_ERROR)

    def test_invalid_request(self) -> None:
        msg = {"id": 1, "method": "ping"}  # falta "jsonrpc": "2.0"
        res = asyncio.run(self.dispatcher.dispatch(msg))
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res["error"]["code"], INVALID_REQUEST)

    def test_method_not_found(self) -> None:
        msg = {
            "jsonrpc": "2.0",
            "id": 99,
            "method": "non_existent_method",
        }
        res = asyncio.run(self.dispatcher.dispatch(msg))
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res["id"], 99)
        self.assertEqual(res["error"]["code"], METHOD_NOT_FOUND)

    def test_tool_registration_and_call(self) -> None:
        def sample_sync_tool(name: str, count: int = 1) -> str:
            return f"Hello {name} x{count}"

        async def sample_async_tool(text: str) -> str:
            return f"Async: {text.upper()}"

        self.dispatcher.register_tool(
            name="sample_sync",
            description="Tool síncrona de teste",
            input_schema={
                "type": "object",
                "properties": {"name": {"type": "string"}, "count": {"type": "integer"}},
                "required": ["name"],
            },
            handler=sample_sync_tool,
        )
        self.dispatcher.register_tool(
            name="sample_async",
            description="Tool assíncrona de teste",
            input_schema={"type": "object", "properties": {"text": {"type": "string"}}},
            handler=sample_async_tool,
        )

        # 1. tools/list
        list_msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        list_res = asyncio.run(self.dispatcher.dispatch(list_msg))
        self.assertIsNotNone(list_res)
        assert list_res is not None
        tools = list_res["result"]["tools"]
        tool_names = [t["name"] for t in tools]
        self.assertIn("sample_sync", tool_names)
        self.assertIn("sample_async", tool_names)

        # 2. tools/call sync
        call_sync_msg = {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "sample_sync", "arguments": {"name": "Biblo", "count": 2}},
        }
        call_sync_res = asyncio.run(self.dispatcher.dispatch(call_sync_msg))
        self.assertIsNotNone(call_sync_res)
        assert call_sync_res is not None
        self.assertEqual(
            call_sync_res["result"],
            {"content": [{"type": "text", "text": "Hello Biblo x2"}], "isError": False},
        )

        # 3. tools/call async
        call_async_msg = {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "sample_async", "arguments": {"text": "mcp"}},
        }
        call_async_res = asyncio.run(self.dispatcher.dispatch(call_async_msg))
        self.assertIsNotNone(call_async_res)
        assert call_async_res is not None
        self.assertEqual(
            call_async_res["result"],
            {"content": [{"type": "text", "text": "Async: MCP"}], "isError": False},
        )

        # 4. tools/call desconhecida
        call_unknown_msg = {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "does_not_exist"},
        }
        call_unknown_res = asyncio.run(self.dispatcher.dispatch(call_unknown_msg))
        self.assertIsNotNone(call_unknown_res)
        assert call_unknown_res is not None
        self.assertEqual(call_unknown_res["error"]["code"], INVALID_PARAMS)

    def test_resource_registration_and_read(self) -> None:
        def get_resource(uri: str) -> str:
            return f"Conteúdo do recurso: {uri}"

        self.dispatcher.register_resource(
            uri_template="biblo://{library}/{path}",
            name="Nota Markdown",
            description="Acesso a notas",
            mime_type="text/markdown",
            handler=get_resource,
        )

        # 1. resources/list
        list_msg = {"jsonrpc": "2.0", "id": 10, "method": "resources/list"}
        list_res = asyncio.run(self.dispatcher.dispatch(list_msg))
        self.assertIsNotNone(list_res)
        assert list_res is not None
        resources = list_res["result"]["resources"]
        self.assertEqual(len(resources), 1)
        self.assertEqual(resources[0]["uriTemplate"], "biblo://{library}/{path}")

        # 2. resources/read
        read_msg = {
            "jsonrpc": "2.0",
            "id": 11,
            "method": "resources/read",
            "params": {"uri": "biblo://Principal/Notas/Intro.md"},
        }
        read_res = asyncio.run(self.dispatcher.dispatch(read_msg))
        self.assertIsNotNone(read_res)
        assert read_res is not None
        contents = read_res["result"]["contents"]
        self.assertEqual(len(contents), 1)
        self.assertEqual(contents[0]["uri"], "biblo://Principal/Notas/Intro.md")
        self.assertIn("Conteúdo do recurso: biblo://Principal/Notas/Intro.md", contents[0]["text"])

    def test_prompts_list_and_get(self) -> None:
        def topic_prompt(topic: str) -> list[dict[str, Any]]:
            return [{"role": "user", "content": {"type": "text", "text": f"Sintetize {topic}"}}]

        self.dispatcher.register_prompt(
            name="synthesize",
            description="Sintetiza um tópico",
            arguments=[{"name": "topic", "description": "Tópico alvo", "required": True}],
            handler=topic_prompt,
        )

        # 1. prompts/list
        list_msg = {"jsonrpc": "2.0", "id": 20, "method": "prompts/list"}
        list_res = asyncio.run(self.dispatcher.dispatch(list_msg))
        self.assertIsNotNone(list_res)
        assert list_res is not None
        self.assertEqual(len(list_res["result"]["prompts"]), 1)

        # 2. prompts/get
        get_msg = {
            "jsonrpc": "2.0",
            "id": 21,
            "method": "prompts/get",
            "params": {"name": "synthesize", "arguments": {"topic": "MCP"}},
        }
        get_res = asyncio.run(self.dispatcher.dispatch(get_msg))
        self.assertIsNotNone(get_res)
        assert get_res is not None
        messages = get_res["result"]["messages"]
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0]["content"]["text"], "Sintetize MCP")


if __name__ == "__main__":
    unittest.main()

