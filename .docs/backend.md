# Regras do backend (`api/`)

## Stack
Python 3.11, FastAPI, pydantic-settings, asyncpg (sem ORM) e cliente `openai`. As versões estão fixadas
em `api/requirements.txt` e `api/requirements-dev.txt`.

## Convenções
- Configuração só em `app/config.py`. `settings` é importado, nunca lido do ambiente direto.
- Rotas em `app/routers/`, todas sob `/api` e protegidas por `Depends(verify_session_token)`. Sessão humana = par TCP `WEB_PROXY_IP` (o `biblo_web`) ou `X-Biblo-Token`; sem login nem cookie (`services/auth_session.py`).
- Escrita de notas por `If-Match` (ETag da revisão); o indexador é avisado por `enqueue_notes` dentro da transação.
- Corpos de requisição são modelos Pydantic. Erros saem como `HTTPException` com `detail` em português.
- Dentro de `BaseHTTPMiddleware`, devolva `JSONResponse`; não levante `HTTPException`, que vira 500.
- Schema por migrações versionadas em `app/db/migrations/NNNN_nome.sql` (aplicadas no boot por `app/db/migrator.py`, reversão
  em `down/`). Migração já aplicada não se edita: crie a próxima. `MigrationError` derruba a subida da API (não é engolido
  como "banco indisponível"). O banco (schema `biblo`) é a fonte das notas; o que o parser extrai do índice legado sobe
  `INDEX_VERSION` em `app/db/__init__.py`.
- Chat e embeddings só por endpoints OpenAI-compatíveis ou Ollama, via `llm_client.py` e `embeddings.py`. Nenhum SDK
  de provedor.
- Falha de LLM ou embeddings é reportada (`LLMUnavailable`, `EmbeddingsUnavailable`), nunca simulada.

## Testes
- `tests/` com pytest + pytest-asyncio (`asyncio_mode=auto`); API testada com `httpx.ASGITransport`.
- Nenhum teste chama um provedor real: `llm_gateway` e `hybrid_search` são substituídos por `monkeypatch`.
- `tests/test_indexer_integration.py` usa Postgres real num database `biblo_test` (só com `BIBLO_TEST_DB=1`).
- Lint: ruff (`E,F,I,B,UP`, linha 130), configurado em `api/pyproject.toml`.

## Comando
```bash
docker compose --profile test run --rm biblo_api_test   # ruff + pytest com Postgres
```
