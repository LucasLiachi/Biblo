<p align="center"><img src=".docs/design-system/brand/app-icon-ink.svg" width="72" alt="Biblo"></p>

# Biblo: Knowledge Studio local-first

Notas em Markdown estilo Obsidian, diagramas e fluxos no Excalidraw e o chat **Pergunte para o Biblo**, que responde com base nos seus arquivos.
Os materiais ficam em **bibliotecas**, cada uma dedicada a um assunto. Tudo roda em localhost, e o banco Postgres é a
fonte da verdade; `./bibliotecas/` serve só como origem de importação.

---

## O que o Biblo faz

| Painel | Recurso |
| :--- | :--- |
| **Bibliotecas** | No primeiro nível, só bibliotecas (a única ação é "Nova biblioteca"). Dentro de cada uma: criar nota, diagrama e pasta, renomear (`F2`), mover arrastando (inclusive entre bibliotecas), excluir para `<biblioteca>/.lixeira/`, filtro por nome |
| **Editor** | CodeMirror 6 com modos Editar, Dividido e Visualizar; `[[wikilinks]]` com autocomplete e `Ctrl+clique`; checklists clicáveis; tabelas; fluxogramas Mermaid; imagens da biblioteca; estrutura do documento; backlinks e links de saída |
| **Canvas** | Excalidraw nativo (`.excalidraw` compatível com excalidraw.com e Obsidian), em português, com Mermaid para diagrama e fontes servidas localmente |
| **Pergunte para o Biblo** | Chat com streaming SSE no escopo de uma biblioteca (ou de todas): busca híbrida (FTS em português sem acento + vetorial pgvector, fundidas por RRF) e citações clicáveis para o arquivo e a linha |

Garantias local-first:

- **Autosave com proteção contra conflito**: grava 1,5 s depois da última edição, com `If-Match`. Se o arquivo mudou
  fora do Biblo (VS Code, `git pull`), aparece um modal para manter a sua versão, usar a do disco ou salvar uma cópia.
  Nada é sobrescrito em silêncio.
- **Banco é a verdade**: notas, revisões e anexos moram no Postgres (schema `biblo`); o índice de busca é derivado e
  reconstruído pelo `reconcile`. `./bibliotecas/` só alimenta a importação.
- **Degradação honesta**: sem Ollama, a busca funciona só por texto e o status avisa. Sem servidor de LLM, o chat
  mostra o erro. Nenhuma resposta, modelo ou arquivo é simulado.

---

## Arquitetura

```mermaid
flowchart LR
  subgraph Navegador["Navegador · 127.0.0.1:2010"]
    UI[React 19 · CodeMirror 6 · Excalidraw]
  end
  subgraph Web[biblo_web · nginx]
    STATIC[SPA + CSP estrita]
  end
  subgraph API["biblo_api · FastAPI · 127.0.0.1:2011"]
    V1[API v1: notas, revisões, If-Match, anexos]
    IDX[Indexador: fila + reconcile]
    RAG[Busca híbrida RRF + chat SSE]
  end
  PG[(Postgres 17 + pgvector<br/>rede interna)]
  LLM[LiteLLM do AILab / Ollama]

  UI --> STATIC --> API
  V1 --> PG
  IDX --> PG
  RAG --> PG
  RAG --> LLM
```

| Camada | Tecnologia |
| :--- | :--- |
| Frontend | React 19, Vite 8, TypeScript, CodeMirror 6, `@excalidraw/excalidraw` 0.18, markdown-it + DOMPurify, Mermaid 11 (sob demanda) |
| Backend | FastAPI, asyncpg, cliente OpenAI-compatível |
| Dados | PostgreSQL 17 + pgvector (HNSW) + FTS `portuguese_unaccent` |
| IA | Chat: LiteLLM do AILab (`ailab_litellm:4000/v1`) ou Ollama `/v1`. Embeddings: Ollama `nomic-embed-text` (768 dim) ou `/v1/embeddings` |
| Design | Tokens e componentes em [`.docs/design-system/`](.docs/design-system/), protegidos por `npm run ds:check` |

---

## Como executar

Pré-requisitos: Docker com Compose v2 e a rede `ailab_net` (`docker network create ailab_net`).

```bash
cp .env.example .env                    # defina DB_PASSWORD (openssl rand -base64 24)
docker compose up -d --build
```

`./bibliotecas/` não é lida pela API: é só origem de importação. Para (re)importar a biblioteca legada `principal`
(idempotente; padrão DRY-RUN, `--apply` grava), monte a origem somente leitura na hora:

```bash
docker compose run --rm -v ./bibliotecas/principal:/importar/principal:ro biblo_api \
  python -m app.importer.principal --from /importar/principal --library second-brain [--apply] [--report arq.json]
```

- Biblo: <http://127.0.0.1:2010>
- API (docs em `BIBLO_ENV=dev`): <http://127.0.0.1:2011/api/docs>
- Postgres: só na rede interna. Para inspecionar: `docker compose -f docker-compose.yml -f docker-compose.debug.yml up -d` (porta `127.0.0.1:2012`)

Busca semântica: Ollama no host com `nomic-embed-text`. Enquanto o provedor não responde, a busca é só textual e o
indexador completa os vetores quando ele volta. Chat: na engrenagem de "Pergunte para o Biblo" configure endereço da API (compatível com OpenAI), token, modelo padrão
e prompt guia. A chave só é preenchida ali (fica em `data/settings.json`, fora do Git), nunca no `.env`. Sem
configuração salva, o endereço vem de `LLM_BASE_URL`.

### Desenvolvimento

```bash
docker compose up -d biblo_postgres biblo_api     # API em 127.0.0.1:2011
cd web && npm ci && npm run dev                    # Vite em 127.0.0.1:2010 com proxy /api
# Dev com Vite: a API não vê o biblo_web, então suba-a com WEB_PROXY_IP=127.0.0.1 (só em dev; nunca em produção).
```

### Verificação

| O quê | Comando |
| :--- | :--- |
| Backend (ruff + pytest, inclui Postgres real) | `docker compose --profile test run --rm biblo_api_test` |
| Frontend (design system + typecheck + testes + build) | `cd web && npm run verify` |
| Só o design system | `cd web && npm run ds:check` |

---

## Segurança

A API não confia em "é localhost". Detalhes em [`.docs/arquitetura.md`](.docs/arquitetura.md).

| Ameaça | Proteção |
| :--- | :--- |
| Site malicioso escrevendo nas bibliotecas (CSRF) | Sem login: a API só trata como humano o pedido que chega pelo `biblo_web` (par TCP, uvicorn com `--no-proxy-headers`; `X-Forwarded-For` forjado é ignorado) ou traz `X-Biblo-Token`; o nginx responde 421 a `Host` desconhecido; escrita exige `application/json`; `Origin` e `Sec-Fetch-Site` verificados (`cross-site` é barrado em todos os métodos sob `/api`) |
| DNS rebinding | Pela 6110, o 421 do nginx a `Host` fora de `localhost`, `127.0.0.1`, `ailab_labframe`; na 6111, o `TrustedHostMiddleware` (`localhost`, `127.0.0.1`, `biblo_api`) |
| Path traversal | `resolve_safe_path`: resolução canônica, sem `..`, sem symlink, sem caminho absoluto, extensões permitidas |
| XSS por nota, asset ou resposta da IA | Markdown sem HTML bruto + DOMPurify; SVG servido como anexo; CSP `script-src 'self'` |
| Exfiltração por prompt injection | Contexto RAG fora do system prompt e escapado; imagens externas bloqueadas no preview e removidas do chat |
| Exposição de rede | Portas só em `127.0.0.1`; Postgres sem porta publicada; API roda com o UID do usuário, não como root |
| Custo de API | Limite de 10 mensagens/min e teto de contexto (`RAG_MAX_CONTEXT_TOKENS`) |

---

## Estrutura

```text
Biblo/
├── api/                    FastAPI: app/{routers,services,middlewares}, schema.sql, tests/
├── web/                    React + Vite: src/{components,lib,hooks,api,styles}
├── examples/bibliotecas/   Biblioteca de exemplo (origem de importação; as suas ficam em ./bibliotecas, fora do Git)
├── scripts/design-system/  sync, check e pre-commit do design system
├── .docs/                  arquitetura.md, backend.md e design-system/ (tokens, componentes, marca, proteção)
├── docker-compose.yml      biblo_postgres, biblo_api, biblo_web (+ perfil test)
└── bibliotecas/            Origem de importação (histórico; a API não lê)
```

## Licença

[MIT](LICENSE).

## Backup e restauração

- **Exportar em Markdown** (sessão humana): `POST /api/v1/export` com `{"library": "<slug>"}` (ou sem corpo para todas) devolve um zip
  com `knowledge/<AREA>/<SUBAREA>/<slug>.md` e `recursos/…`; arquivadas ficam em `_arquivadas/`. Reimporta com `python -m app.importer --from <pasta do zip>`.
- **Backup do banco à mão:** `bash scripts/backup.sh` grava `backups/biblo-<data>.sql.gz` (pasta fora do Git; mantém os 14 mais recentes
  e falha se o dump vier vazio). Usa as variáveis do próprio container `biblo_postgres`, não lê `.env`.
- **Agendar no cron do host** (exemplo, não instalado): `0 3 * * * cd /caminho/para/AILab/Biblo && bash scripts/backup.sh >> backups/backup.log 2>&1`
- **Restaurar:** `bash scripts/restore.sh [--dry-run] backups/biblo-<data>.sql.gz` restaura **só** num container descartável
  `biblo_restore_test` (sem porta nem volume) e recusa `biblo_postgres`. Voltar dados ao banco real é decisão e ação do humano.
