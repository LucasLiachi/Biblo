from fastapi import Request, Security, status
from fastapi.responses import JSONResponse
from fastapi.security import APIKeyHeader, HTTPAuthorizationCredentials, HTTPBearer
from starlette.middleware.base import BaseHTTPMiddleware

from app.config import settings
from app.services import auth_session

X_BIBLO_TOKEN_HEADER = APIKeyHeader(name="X-Biblo-Token", auto_error=False)
_BEARER_DOC = HTTPBearer(auto_error=False)

UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
MULTIPART_PATHS = {"/api/assets", "/api/v1/attachments"}

CSP_POLICY = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; "
    "worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
)


def _token_matches(candidate: str | None) -> bool:
    return auth_session.token_matches(candidate)


async def verify_session_token(
    request: Request,
    _header: str | None = Security(X_BIBLO_TOKEN_HEADER),
    credentials: HTTPAuthorizationCredentials | None = Security(_BEARER_DOC),
) -> None:
    """Sessão humana das rotas legadas: exatamente `access.require_human_session`.

    Token de serviço válido recebe 403 (inválido, 401).
    """
    from app.middlewares.access import require_human_session  # access importa este módulo

    await require_human_session(request, _header, credentials)


def _reject(code: int, detail: str) -> JSONResponse:
    return JSONResponse(status_code=code, content={"detail": detail})


class SecurityMiddleware(BaseHTTPMiddleware):
    """Barreiras de origem para requisições que alteram as bibliotecas.

    Erros são devolvidos como JSONResponse: HTTPException levantada dentro de
    BaseHTTPMiddleware não passa pelos exception handlers e viraria 500.
    """

    async def dispatch(self, request: Request, call_next):  # type: ignore[no-untyped-def]
        # A autenticação é pelo IP (biblo_web): uma página de outro site não pode usá-la, nem para ler.
        if request.url.path.startswith("/api") and request.headers.get("sec-fetch-site") == "cross-site":
            return _reject(status.HTTP_403_FORBIDDEN, "Requisição cross-site bloqueada.")
        if request.method in UNSAFE_METHODS:
            origin = request.headers.get("origin")
            if origin and origin not in settings.ALLOWED_ORIGINS:
                return _reject(status.HTTP_403_FORBIDDEN, "Origem não autorizada.")

            content_type = request.headers.get("content-type", "")
            if request.url.path in MULTIPART_PATHS:
                if not content_type.startswith("multipart/form-data"):
                    return _reject(status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "Upload requer multipart/form-data.")
            elif request.method != "DELETE" and not content_type.startswith("application/json"):
                return _reject(
                    status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                    "Escritas requerem Content-Type: application/json.",
                )

        response = await call_next(request)
        response.headers.setdefault("Content-Security-Policy", CSP_POLICY)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response
