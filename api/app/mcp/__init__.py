"""Módulo do servidor MCP (Model Context Protocol) para Biblo."""

import sys
import types
from typing import Any

# Compatibilidade graciosa para execução standalone em ambientes sem dependências web (FastAPI/Pydantic)
if "fastapi" not in sys.modules:
    try:
        import fastapi  # noqa: F401
    except ImportError:
        _fastapi = types.ModuleType("fastapi")

        class _Status:
            HTTP_200_OK = 200
            HTTP_201_CREATED = 201
            HTTP_202_ACCEPTED = 202
            HTTP_204_NO_CONTENT = 204
            HTTP_400_BAD_REQUEST = 400
            HTTP_403_FORBIDDEN = 403
            HTTP_404_NOT_FOUND = 404
            HTTP_409_CONFLICT = 409
            HTTP_413_REQUEST_ENTITY_TOO_LARGE = 413
            HTTP_428_PRECONDITION_REQUIRED = 428
            HTTP_503_SERVICE_UNAVAILABLE = 503

        class _HTTPException(Exception):
            def __init__(self, status_code: int, detail: Any = None) -> None:
                super().__init__(str(detail))
                self.status_code = status_code
                self.detail = detail

        class _Response:
            def __init__(self, content: Any = None, status_code: int = 200, **kwargs: Any) -> None:
                self.content = content
                self.status_code = status_code

        class _JSONResponse(_Response):
            pass

        class _StreamingResponse(_Response):
            pass

        class _APIRouter:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                pass

            def get(self, *args: Any, **kwargs: Any):
                return lambda f: f

            def post(self, *args: Any, **kwargs: Any):
                return lambda f: f

            def put(self, *args: Any, **kwargs: Any):
                return lambda f: f

            def delete(self, *args: Any, **kwargs: Any):
                return lambda f: f

        _fastapi.status = _Status()  # type: ignore[attr-defined]
        _fastapi.HTTPException = _HTTPException  # type: ignore[attr-defined]
        _fastapi.APIRouter = _APIRouter  # type: ignore[attr-defined]
        _fastapi.Query = lambda default=..., **kwargs: default  # type: ignore[attr-defined]
        _fastapi.Request = object  # type: ignore[attr-defined]
        _fastapi.Response = _Response  # type: ignore[attr-defined]
        _fastapi.Header = lambda default=None, **kwargs: default  # type: ignore[attr-defined]
        _fastapi.Depends = lambda dependency=None: None  # type: ignore[attr-defined]
        sys.modules["fastapi"] = _fastapi

        _responses = types.ModuleType("fastapi.responses")
        _responses.Response = _Response  # type: ignore[attr-defined]
        _responses.JSONResponse = _JSONResponse  # type: ignore[attr-defined]
        _responses.StreamingResponse = _StreamingResponse  # type: ignore[attr-defined]
        _responses.FileResponse = _Response  # type: ignore[attr-defined]
        sys.modules["fastapi.responses"] = _responses

if "pydantic" not in sys.modules:
    try:
        import pydantic  # noqa: F401
    except ImportError:
        _pydantic = types.ModuleType("pydantic")
        _pydantic.field_validator = lambda *args, **kwargs: (lambda f: f)  # type: ignore[attr-defined]
        _pydantic.BaseModel = object  # type: ignore[attr-defined]
        sys.modules["pydantic"] = _pydantic

        _ps = types.ModuleType("pydantic_settings")

        class _BaseSettings:
            def __init__(self, **kwargs: Any) -> None:
                for k, v in kwargs.items():
                    setattr(self, k, v)

        _ps.BaseSettings = _BaseSettings  # type: ignore[attr-defined]
        _ps.SettingsConfigDict = lambda **kwargs: {}  # type: ignore[attr-defined]
        sys.modules["pydantic_settings"] = _ps

from app.mcp.dispatcher import McpDispatcher
from app.mcp.protocol import MCP_PROTOCOL_VERSION, McpError

__all__ = ["McpDispatcher", "McpError", "MCP_PROTOCOL_VERSION"]

