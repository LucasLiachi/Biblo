# Arquitetura do Biblo

## Serviços (`docker-compose.yml`)

| Serviço | Imagem / build | Porta no host | Redes |
| :--- | :--- | :--- | :--- |
| `biblo_web` | `web/Dockerfile` (nginx sem root) | `127.0.0.1:2010` → 8080 | `biblo_net` |
| `biblo_api` | `api/Dockerfile` (FastAPI, UID do usuário) | `127.0.0.1:2011` → 8000 | `biblo_net`, `ailab_net` |
| `biblo_postgres` | `pgvector/pgvector:pg17` | nenhuma | `biblo_net` |
| `biblo_api_test` | `api/Dockerfile` alvo `test` (perfil `test`) | nenhuma | `biblo_net` |

`docker-compose.debug.yml` publica o Postgres em `127.0.0.1:2012`. O nginx serve a SPA e repassa `/api/` para a API
(SSE sem buffer).

## Bibliotecas

- O banco (schema `biblo`) é a fonte das notas, pastas e bibliotecas, servidas pela API v1 (`/api/v1`). A API antiga de
  arquivos (`/api/files`, `/api/folders`, `/api/assets`, `/api/libraries`, `/api/links`, `/api/graph/local`, `/api/search`)
  e o mount `./bibliotecas` foram removidos na KB-T08; a pasta `Biblo/bibliotecas/` no host é só histórico (não é lida nem apagada).

## API

Rotas sob `/api`. Todas, exceto `/api/health` e `/api/session`, exigem sessão humana: pedido cujo par TCP é o `biblo_web`
(`WEB_PROXY_IP`, 172.31.61.10, uvicorn com `--no-proxy-headers`) ou o header `X-Biblo-Token` (scripts na 6111, com limite por IP). Não há login nem cookie.

| Método | Rota | Resposta |
| :--- | :--- | :--- |
| GET | `/health` | `status`, `db_connected` |
| GET | `/session` | `{"authenticated": bool}` (só confere; não emite nada) |
| GET | `/models?all=` | Modelos de chat do servidor configurado (filtro remove embedding, imagem, áudio, vídeo, TTS, tempo real, robótica e agentes; `all=true` devolve a lista crua); 503 se indisponível |
| GET | `/settings/llm` | `{base_url, has_api_key, default_model, guide_prompt, embedding_provider, embedding_model, embedding_dim}` (o token nunca é devolvido) |
| PUT | `/settings/llm` `{base_url, api_key?, default_model, guide_prompt, embedding_provider?, embedding_model?}` | Salva e reconfigura chat e embeddings; campo omitido mantém, `api_key: ""` remove; trocar embeddings invalida e recalcula os vetores; 422 se a URL não for http(s) |
| POST | `/settings/llm/test` (mesmo corpo) | `{models, embedding_models}` sem salvar; 502 com o motivo da falha |
| POST | `/settings/embeddings/test` (mesmo corpo) | `{dimensions, model}` gerando um vetor de teste; 400 se desativado; 502 com o motivo |
| POST | `/chat/stream` `{model, messages, library?}` | SSE: `citations`, `token`*, `error`?, `done`; 429 acima de 10/min |
| GET | `/index/status` | Estado do indexador |
| POST | `/index/rebuild` | 202; reindexação completa |

Notas, pastas, bibliotecas, anexos, links, grafo e busca estão na API v1 (`/api/v1`, `api/app/routers/`). Citação do chat: `{chunk_id, path, title, kind, heading, start_line, end_line, snippet, score}`.

Barreiras (`api/app/middlewares/security.py`, `main.py`):

- `TrustedHostMiddleware` (`localhost`, `127.0.0.1`, `biblo_api`).
- CORS só para `http://localhost:2010` e `http://127.0.0.1:2010`.
- Escritas exigem `application/json` (multipart nos anexos v1).
- `Origin` fora da lista ou `Sec-Fetch-Site: cross-site` → 403.
- CSP, `nosniff`, `X-Frame-Options: DENY` e `Referrer-Policy: no-referrer` em toda resposta.

## MCP (`api/app/mcp/`, `routers/mcp_routes.py`)

Só leitura; as ferramentas de escrita (`biblo_write_note`, `biblo_append_note`, `biblo_create_atomic_note`) respondem
desligadas. Transportes: stdio (`python -m app.mcp`, dentro do container) e HTTP SSE (`GET /api/mcp/sse` +
`POST /api/mcp/messages`). O HTTP exige a mesma credencial de leitura da API v1 (sessão, `X-Biblo-Token` ou token de
serviço com `ler`), e a sessão SSE só aceita comandos de quem a abriu.

| Ferramenta | Para quê |
| :--- | :--- |
| `biblo_catalog` | Bibliotecas, contagens e árvore com títulos (até 500; acima, só contagens) |
| `biblo_list_libraries` · `biblo_list_notes` · `biblo_search` | Listar e buscar (busca textual) |
| `biblo_read_note` · `biblo_read_note_by_name` | Ler pelo id, ou pelo título, slug ou `[[wikilink]]` |
| `biblo_get_context` · `biblo_related` | Links, backlinks, grafo local e notas parecidas |
| `biblo_validate_markdown` · `biblo_validate_links` | Conferir rascunho ou nota (links, imagens, frontmatter, CONTRATO) e links quebrados por página |
| `biblo_note_history` · `biblo_read_revision` | Revisões e diff entre elas |

## Índice (`api/app/db/migrations/`, `db/__init__.py`)

| Tabela | Conteúdo |
| :--- | :--- |
| `chunks` | `note_id` (obrigatório), `ordinal`, `start_line`, `end_line`, `heading`, `text`, `embedding vector(768)` (nulo sem provedor), `embedding_model`, `tsv` (`portuguese_unaccent`, título com peso A) |
| `index_meta` | `schema_version`, provedor, modelo e dimensão de embeddings |

As tabelas `documents` e `links` do índice de arquivos antigo saíram na migração `0004` (KB-D11). Links e backlinks
moram em `biblo.note_links`.

O schema evolui por migrações versionadas (`NNNN_nome.sql`), aplicadas na subida; migração falha impede a API de subir.
O conhecimento (notas, revisões, anexos) mora no schema `biblo` e é a fonte da verdade; nunca é recriado. Este índice
é derivado e descartável: se `schema_version` difere de `INDEX_VERSION`, só ele é esvaziado e reconstruído.

## Indexador (`api/app/services/indexer.py`)

- **Fonte**: as notas do banco (`biblo.notes`). Não há watcher de disco. Os chunks ficam em `public.chunks` por `note_id`.
- **Escrita**: cada gravação de nota chama `enqueue_notes` dentro da transação; o worker espera o commit, aplica debounce e
  reindexa (chunks, tags e links derivados).
- **Reconcile** (`reconcile`, na subida e em `POST /api/index/rebuild`): indexa as notas ativas sem chunks (`force`: todas) e
  remove da busca os chunks de notas arquivadas. `GET /api/index/status` informa estado, contagens e último erro.
- **Parser** (`parser.py`):
  - Markdown: um chunk por seção, quebrado em ~1.500 caracteres. O frontmatter fica fora, e o `title:` do frontmatter
    ou o primeiro H1 vira o título.
  - Excalidraw: `diagram_to_text` gera seções, fluxos (`A --[rótulo]--> B`), elementos e anotações, ignorando `files`
    (base64) e elementos excluídos.
  - Wikilinks dentro de código são ignorados.
- **Embeddings** (`embeddings.py`): configurados na tela do Biblo (`chat` = mesmo servidor e token do chat,
  `/embeddings` com `dimensions: 768`; `ollama` = `/api/embed`; `none`) ou, sem configuração salva, por `EMBEDDING_*`.
  Servidor que recusar `dimensions` recebe a chamada sem o campo; `index` ausente na resposta vale a posição na lista.
  - Escritor (`Indexer.embed_pending`, KB-D10): depois de cada lote e de cada reconcile, uma tarefa em segundo plano
    preenche, em lotes de 32 e fora da transação de indexação, os chunks sem vetor ou com vetor de outro modelo. Só grava
    se o chunk não mudou no meio do caminho.
  - Falha ou indisponibilidade: o chunk fica sem vetor, `GET /api/index/status` mostra `embeddings_error` e a próxima
    tentativa espera 60 s. Trocar a configuração tenta na hora.
  - Trocar o modelo refaz os vetores do modelo antigo; até lá, a busca vetorial ignora os vetores antigos.
- **Limites**: documentos acima de `MAX_DOCUMENT_MB` não são indexados nem gravados; no máximo `MAX_CHUNKS_PER_DOC`
  por documento.

## Busca e Pergunte para o Biblo (`api/app/services/rag.py`, `routers/chat.py`)

- **Texto**: `plainto_tsquery` com OR entre os termos, ordenado por `ts_rank_cd`.
- **Vetor**: cosseno (HNSW) só entre chunks do modelo atual.
- **Fusão**: Reciprocal Rank Fusion (k = 60). Sem embeddings, o modo é `text`.
- **`GET /api/v1/search`**: `mode=text` (padrão, o de sempre) ou `mode=hybrid` (texto + vetor por nota, RRF). A resposta
  diz o modo que de fato rodou: sem embeddings, `hybrid` vira `text`. A paleta de comandos pede `hybrid`.
- **Escopo**: com `library`, texto e vetor só consideram documentos cujo `path` começa por `<biblioteca>/`.
- **Wikilinks** (`links_graph.resolve_key`): o último segmento entre os slugs da biblioteca da nota; sem destino lá,
  `[[outra-biblioteca/…/nota]]` acha a nota na biblioteca cujo slug é o primeiro segmento. Os backlinks seguem os links
  resolvidos (`biblo.note_links`) e podem vir de outra biblioteca.
- **Chat**: system prompt fixo; os trechos vão numa mensagem de usuário separada, em
  `<retrieved_documents><document path heading lines>`, com atributos e texto escapados e limitados a
  `RAG_MAX_CONTEXT_TOKENS × 4` caracteres. O histórico segue depois.
- **Configuração da LLM** (`services/llm_settings.py`): `data/settings.json` (fora das bibliotecas e do Git, permissão
  0600) guarda endereço, token, modelo padrão e prompt guia; o token só é preenchido na tela (não há variável de
  ambiente para ele); endereço ausente cai em `LLM_BASE_URL`.
- **Prompt guia**: anexado ao system prompt dentro de `<guia>`, depois das regras fixas, que continuam valendo.
- O stream usa o cliente `openai` no endereço configurado com `metadata: {tags: ["biblo", "rag"], trace_user_id}` e é
  encerrado quando o cliente desconecta.
- `metadata` (tags de rastreamento do LiteLLM/Langfuse) vai na primeira chamada. Se o servidor recusar o campo (400 citando
  `metadata`, como o endpoint OpenAI-compatível do Gemini), a chamada é refeita sem ele e o campo deixa de ser enviado
  até a configuração mudar. Limite de saída: 4.096 tokens.

## Frontend (`web/src`)

| Arquivo | Papel |
| :--- | :--- |
| `App.tsx` | Estado dos documentos abertos, autosave por caminho (1,5 s), conflito, gestão de pastas, polling de 4 s (árvore, índice, documento ativo) |
| `api/client.ts` | Chamadas e leitura do SSE (sem login) |
| `components/MarkdownEditor.tsx`, `MarkdownPreview.tsx` | CodeMirror 6 e preview |
| `components/DiagramCanvas.tsx` | Excalidraw (carregado sob demanda) |
| `components/LibraryTree.tsx`, `DocumentTabs.tsx`, `Breadcrumb.tsx` | Navegação |
| `components/ChatPanel.tsx`, `LLMSettingsDialog.tsx`, `CitationBadge.tsx`, `CommandPalette.tsx` | Pergunte para o Biblo, configuração da LLM e busca |
| `components/ErrorBoundary.tsx` | Isola falhas de cada painel |
| `components/AppHeader.tsx`, `SyncIndicator.tsx`, `BrandMark.tsx`, `Dialog.tsx`, `ConflictModal.tsx` | Moldura do app |
| `lib/markdown.ts` | markdown-it (sem HTML bruto) + DOMPurify, wikilinks, checklists, Mermaid, imagens só da biblioteca da nota |
| `lib/excalidraw.ts` | Leitura de cenas e conversão de arquivos fora do formato nativo |
| `excalidraw-assets.ts` | `EXCALIDRAW_ASSET_PATH` local (fontes copiadas por `scripts/copy-excalidraw-assets.mjs`) |

## Configuração (`.env`)

| Variável | Padrão |
| :--- | :--- |
| `DB_PASSWORD` | obrigatória; placeholders públicos são recusados |
| `LLM_BASE_URL` | `http://ailab_litellm:4000/v1` (a chave só na tela de Configurações) |
| `EMBEDDING_PROVIDER` / `EMBEDDING_BASE_URL` / `EMBEDDING_MODEL` / `EMBEDDING_DIM` | `ollama` / `http://host.docker.internal:11434` / `nomic-embed-text` / `768` |
| `MAX_DOCUMENT_MB` / `MAX_CHUNKS_PER_DOC` | 5 / 100 |
| `RAG_MAX_CONTEXT_TOKENS` | 4000 |
| `BIBLO_ENV` | `dev` (habilita `/api/docs`) |
| `BIBLO_UID` / `BIBLO_GID` | 1000 / 1000 |
