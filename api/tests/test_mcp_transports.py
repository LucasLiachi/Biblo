"""Testes unitários e de integração para os transportes Stdio e SSE do MCP."""

import asyncio
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import app.mcp  # noqa: F401
from app.mcp.dispatcher import McpDispatcher
from app.mcp.protocol import MCP_PROTOCOL_VERSION
from app.mcp.stdio_server import create_configured_dispatcher, run_stdio_server
from app.routers.mcp_routes import (
    _active_sessions,
    _dispatcher,
    mcp_messages_endpoint,
)


class TestMcpTransports(unittest.TestCase):
    """Valida os transportes Stdio e SSE HTTP."""

    def setUp(self) -> None:
        self.temp_dir = tempfile.mkdtemp(prefix="biblo_test_transports_")
        self.root = Path(self.temp_dir)
        (self.root / "Principal").mkdir(parents=True)

    def tearDown(self) -> None:
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_stdio_server_loop(self) -> None:
        """Simula execução completa de mensagens JSON-RPC em stdin/stdout."""
        input_data = (
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}) + "\n"
            + json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}) + "\n"
            + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"}) + "\n"
        )
        fake_stdin = io.StringIO(input_data)
        fake_stdout = io.StringIO()

        with patch("sys.stdin", fake_stdin), patch("sys.stdout", fake_stdout):
            asyncio.run(run_stdio_server(libraries_root=self.root))

        output_lines = [line.strip() for line in fake_stdout.getvalue().splitlines() if line.strip()]
        self.assertEqual(len(output_lines), 2)  # initialize e ping geram resposta; notificação não

        res1 = json.loads(output_lines[0])
        self.assertEqual(res1["id"], 1)
        self.assertEqual(res1["result"]["protocolVersion"], MCP_PROTOCOL_VERSION)

        res2 = json.loads(output_lines[1])
        self.assertEqual(res2["id"], 2)
        self.assertEqual(res2["result"], {})

    def test_sse_messages_endpoint_session_not_found(self) -> None:
        """Tentativa de POST em sessão inexistente deve retornar 404."""
        mock_request = MagicMock()
        mock_request.json = AsyncMock(return_value={"jsonrpc": "2.0", "id": 1, "method": "ping"})

        res = asyncio.run(
            mcp_messages_endpoint(request=mock_request, session_id="sessao-fantasma")
        )
        self.assertEqual(res.status_code, 404)

    def test_sse_messages_endpoint_success(self) -> None:
        """POST em sessão ativa despacha a requisição e enfileira resposta no canal SSE."""
        session_id = "test-session-123"
        queue: asyncio.Queue[str] = asyncio.Queue()
        _active_sessions[session_id] = queue

        try:
            mock_request = MagicMock()
            mock_request.json = AsyncMock(
                return_value={"jsonrpc": "2.0", "id": 99, "method": "ping"}
            )

            res = asyncio.run(
                mcp_messages_endpoint(request=mock_request, session_id=session_id)
            )
            self.assertEqual(res.status_code, 202)

            # Verifica se a resposta foi enfileirada para o stream SSE
            self.assertFalse(queue.empty())
            queued_msg = queue.get_nowait()
            data = json.loads(queued_msg)
            self.assertEqual(data["id"], 99)
            self.assertEqual(data["result"], {})
        finally:
            _active_sessions.pop(session_id, None)


if __name__ == "__main__":
    unittest.main()
