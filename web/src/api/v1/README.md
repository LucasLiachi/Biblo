# Cliente da API v1 (`web/src/api/v1`)

Cliente tipado da API v1 do Biblo (spec `FEAT_BIBLO_CONHECIMENTO_NO_BANCO` § 3.1–§ 3.3), com erros tipados,
fixtures deterministas e um mock server em memória. Entregue no **ED-T01**. O cliente antigo de arquivos
(`web/src/api/client.ts`, `/api/*`) continua sendo o que a interface usa até o ED-T11; os dois convivem.

| Arquivo | O que tem |
| :--- | :--- |
| `types.ts` | Tipos do contrato (snake_case, igual ao JSON): `Note`, `NoteRevision`, `RevisionType`, `Delivery`, `Taxonomy`… |
| `client.ts` | `createApiV1(options)` → `ApiV1` |
| `errors.ts` | `ApiV1Error` e subclasses por status |
| `helpers.ts` | `lastNonAutosave`, `undoTarget`, `ifMatch`, `parseRevisionTag` |
| `fixtures.ts` | `createFixtures()`, `FIXTURE_IDS`, `TAXONOMY` |
| `mock.ts` | `createMockApi()`: `fetch` falso que implementa a API em memória |
| `wiki.ts` | Funções puras do mock (wikilinks, tags, frontmatter, diff). Não é o parser do editor (ED-T04) |
| `index.ts` | Reexporta tudo: `import { createApiV1, ConflictError } from "../api/v1"` |

## Uso na aplicação

```ts
import { createApiV1 } from "../api/v1";

export const apiV1 = createApiV1(); // base /api/v1, confere a sessão em GET /api/session (cookie HttpOnly)
const tree = await apiV1.libraries.tree(libraryId);
```

Opções: `baseUrl` (padrão `/api/v1`), `fetch` (injetável), `sessionUrl` (`null` desliga a sessão, ex.: cliente com
token de API) e `onNeedsLogin` (padrão `signalNeedsLogin`, que dispara o evento `biblo:needs-login` em `window`).

### Sessão humana (login com o token)

Nenhuma rota entrega o token: a pessoa o cola uma vez na tela `Login` (`components/Login.tsx`), e a API grava o cookie
HttpOnly `biblo_session` (7 dias). O token não fica em `localStorage`, `sessionStorage` nem em estado global.

- `api.session` (ou `createSessionClient({ fetch? })`): `check()` → `GET /api/session` (`{authenticated}`) ·
  `login(token)` → `POST /api/session` `{"token"}` (204; 401 `UnauthorizedError`; 429 `TooManyRequestsError` com
  `retryAfter` em segundos, do `Retry-After`; 422 `ValidationError`; 403 `ForbiddenError`) · `logout()` → `DELETE` (401 conta como "já saiu"; rede/5xx rejeitam e a sessão continua).
- Antes da primeira chamada o cliente confere a sessão uma vez. Sem sessão ele **não** tenta abrir: chama
  `onNeedsLogin` e lança `UnauthorizedError` sem chamar a rota. Um 401 de qualquer rota faz o mesmo (expirou ou saiu)
  e a sessão volta a ser conferida na próxima chamada. O cliente de arquivos antigo (`api/client.ts`) segue a mesma regra.
- As telas usam `useSession()` (`hooks/useSession.ts`): `status` (`checking` · `authenticated` · `needsLogin` ·
  `error`), `needsLogin`, `reason` (`initial` · `expired` · `logout`), `login`, `logout`, `retry`.
- Todo POST/PATCH/PUT leva `Content-Type: application/json` (ou é multipart). POSTs sem corpo (`notes.unarchive`,
  `revisions.restore`) mandam `{}`.
Todo método de leitura (GET) aceita, por último, `{ signal }` para cancelar (`AbortController`).

### Grupos de métodos

| Grupo | Métodos |
| :--- | :--- |
| `notes` | `list(query)` → `Page<NoteSummary>` (sem `status` = só `ativa`; paginado: `limit` padrão 100, máximo 1000, `offset`) · `get(id)` · `create(input)` · `update(id, patch, revision, save)` · `archive(id, revision)` · `unarchive(id, revision)` · `move(id, {folder_id}, revision)` · `rename(id, {slug, title?, dry_run?}, revision)` |
| `revisions` | `list(noteId)` · `get(revisionId)` · `diff(noteId, from, to)` · `restore(noteId, revisionId, revision)` |
| `folders` | `list(libraryId)` · `create` · `update(id, {name?, parent_id?})` · `delete(id)` |
| `libraries` | `list` · `get` · `create` · `tree(id)` |
| `attachments` | `list(query)` · `upload(file, {library_id, note_id?, name?})` · `url(id)` (sem rede) |
| `tags` · `links` · `graph` · `search` | `tags.list` · `links.outgoing/backlinks/resolve` · `graph.local(noteId, 1\|2)/global(filtro)` · `search.query` |
| `deliveries` · `taxonomy` | `deliveries.list(query)` (só leitura no front) · `taxonomy.get()` |
| raiz | `importMarkdown({library_id, folder_id, files, attachments})` · `export({library_id?})` → `{blob, filename}` |
| `clients` | `list` · `create({name, scopes})` → `{client, token}` (token só aqui) · `revoke(id)` |

### Salvamento e revisões (§ 3.3)

`update(id, patch, revision, save)`: `save` é `{type: "autosave"}`, `{type: "manual", message?}` ou
`{type: "nomeada", label, message?}`. `restauracao` vem de `revisions.restore` e `entrega` só do Vegapunk.
"Descartar alterações": `lastNonAutosave(await revisions.list(id))` e restaure essa revisão (ou só recarregue).

**Compactação de autosave é do servidor** (autosaves com mais de 24 h entre duas revisões não-autosave viram um só).
O front não depende dela: não conte com a numeração nem com a presença de autosaves antigos no histórico;
referencie revisões pelo `id` que a API devolveu.

| Ação | Revisão criada | Autor |
| :--- | :--- | :--- |
| Autosave / Salvar / Salvar versão | `autosave` / `manual` / `nomeada` | `humano` |
| Restaurar | `restauracao` (a nota continua no status em que estava) | `humano` |
| Arquivar, desarquivar, mover, renomear | `manual` (o corpo pode não mudar, mas a `current_revision` muda) | `humano` |
| Wikilinks atualizados em **outras** notas por um rename | `manual`, uma por nota afetada | `sistema` |
| Entrega do Vegapunk | `entrega` | `vegapunk` |

Todas mudam a `current_revision`: depois de qualquer uma, use o `current_revision` da nota devolvida no próximo `If-Match`.
Um rename também muda a `current_revision` das notas **ativas** que linkavam para ela (as abas abertas dessas notas recebem 409).
Notas arquivadas que linkavam ficam intactas: o rename não as lista em `affected_notes` (nem no `dry_run`), não reescreve
o corpo delas e não cria revisão (KB § 12).

**Nota arquivada** só aceita leitura, `revisions.restore` e `notes.unarchive`. `update`, `move`, `rename` e `archive`
sobre ela dão `ConflictError` com mensagem "nota arquivada". `unarchive` numa nota ativa também dá 409.

**"Desfazer" entrega**: `undoTarget(delivery)` devolve a ação, nunca `null`:
- `revisar` → `{action: "restaurar", note_id, revision_id}`: chame `revisions.restore(note_id, revision_id, rev)`;
- `criar` → `{action: "arquivar", note_id, requires_confirmation: true}`: peça confirmação ao humano e chame `notes.archive`.

**Wikilinks resolvem só dentro da mesma biblioteca.** `[[Epistemologia]]` em `rascunhos` não aponta para a
`Epistemologia` da `second-brain` (é link quebrado lá); `links.resolve` sempre recebe a biblioteca.

### Concorrência e erros

Toda escrita sobre nota existente manda `If-Match: "<current_revision>"` (o número entre aspas). Os erros:

| Status | Classe | Campos úteis |
| :--- | :--- | :--- |
| 401 | `UnauthorizedError` | sem nova tentativa: o cliente sinaliza "precisa login" (`onNeedsLogin`) |
| 403 | `ForbiddenError` | `message` (ex.: escopo sem permissão) |
| 404 | `NotFoundError` | |
| 409 | `ConflictError` (alias `ConflictErrorV1`) | `current: NoteRevision \| null` (a revisão atual, para o `ConflictModal`), `sentRevision` |
| 413 | `PayloadTooLargeError` | também lançado no cliente para anexo > 50 MB (K1), em `attachments.upload` e nos `attachments` de `importMarkdown`, sem chamar a API |
| 422 | `ValidationError` | `fields: {field, message, type?}[]` (`field` sem `body.`, ex.: `frontmatter.tipo`), `messageFor(field)` |
| outros | `ApiV1Error` | `status`, `detail` cru |

> **Dois `ConflictError`.** O cliente de arquivos (`api/client.ts`) tem um `ConflictError` diferente (`theirs`,
> `theirsEtag`). Enquanto os dois convivem, importe o do v1 como **`ConflictErrorV1`** (mesma classe) e o
> `instanceof` certo para cada cliente. O ED-T11 remove o antigo.

```ts
try {
  note = await api.notes.update(note.id, { body }, note.current_revision, { type: "manual" });
} catch (e) {
  if (e instanceof ConflictErrorV1) openConflictModal(body, e.current);
  else if (e instanceof ValidationError) setFieldError("area", e.messageFor("area"));
  else throw e;
}
```

## Uso nos testes dos outros tickets

Sem rede (Constitution § 7). Cada teste cria o seu mock: o estado é isolado por instância.

```ts
import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";

const mock = createMockApi();                  // estado a partir de createFixtures()
const api = createApiV1({ fetch: mock.fetch }); // injete `api` no componente/hook (prop ou contexto)

await api.notes.get(FIXTURE_IDS.transformers);
expect(mock.calls.at(-1)).toMatchObject({ method: "GET", path: `/notes/${FIXTURE_IDS.transformers}` });
expect(mock.calls.filter((c) => c.method === "PATCH").map((c) => c.body.save.type)).toEqual(["manual"]); // CA3
```

- `mock.calls`: `{method, path (com query), headers, body}` (JSON já lido ou `FormData`).
- `mock.failNext({method?, path?, status, detail?}, {times?})`: simula 403/500 (e 401 pontual; o cliente não tenta de novo).
- Sessão: `createMockApi({ authenticated?: boolean = true, token?: string = "token-de-teste" })`. `mock.session.authenticated`
  (leitura e escrita) e `mock.session.expire()`. Sem sessão, toda rota da v1 sem `Authorization` responde 401. Login:
  token certo → 204; errado → 401; corpo sem `token` → 422; 5 erros seguidos → 429 com `Retry-After: 60`.
- POST, PATCH e PUT sem `Content-Type: application/json` (e sem multipart) → 415, como o `security.py`; DELETE não exige.
- O 429 do mock é simplificado (5 erros seguidos). O servidor real conta toda tentativa de login numa janela de tempo,
  por IP e no total.
- `GET /notes` pagina como o servidor: `limit` padrão 100 (1 a 1000, fora disso 422) e `offset` ≥ 0; `total` traz a
  contagem completa. **Listagens completas** usam `libraries.tree(id)` (`/libraries/{id}/tree`) ou paginam por `total`
  (`offset += limit` até `offset >= total`); nunca suponha que `notes.list()` sem `limit` traz tudo.
- `mock.db`: estado vivo (para conferir efeitos). `mock.reset()` volta às fixtures.
- Escrita sem `If-Match` → 428; `If-Match` velho → 409 com `current`; CONTRATO violado na `second-brain` → 422.
- Para usar só os dados (sem cliente): `createFixtures()` devolve cópia nova a cada chamada.

### O que há nas fixtures (`FIXTURE_IDS`)

| Item | Para que serve |
| :--- | :--- |
| `second-brain` (valida o CONTRATO) e `rascunhos` (não valida) | K3 |
| 12 notas em `knowledge/<AREA>/<SUBAREA>` (TEC/IA, DEV, SEG, DADOS; ADM/FIN, GEST; HUM/FIL; IDI/EN) + 2 em `rascunhos` | árvore, propriedades |
| `transformers`: 6 revisões (manual importação, autosave, manual, nomeada, restauracao, autosave) | histórico, diff, descartar (CA3, CA4) |
| `transformers` linka `attention` (com apelido), `embeddings#Definição` e `nota-inexistente` (quebrado); embute `diagrama-transformers.png` | wikilinks, grafo, anexos |
| `rag` cita "embeddings vetoriais" sem link | menções (CA2) |
| `ragDuplicate` (possível duplicata), `orphan` (órfã), `leadership` (sem fonte), `longNote` (> 800 palavras), `outOfTaxonomy` (SOC/XYZ em `rascunhos`) | saúde (CA8) |
| `ideias-soltas` (rascunhos) escreve `[[Epistemologia]]` | armadilha: não pode desorfanar a nota da `second-brain` (links não cruzam bibliotecas). Essas propriedades têm teste em `fixtures.test.ts` |
| `hostile`: `<script>`, `onerror`, `javascript:`, `data:` e imagem externa, entregue pelo Vegapunk | segurança (CA9) |
| entregas `deliveryCriar` (hostile, r1) e `deliveryRevisar` (pgvector r2, anterior r1) | entregas (CA6) |
| 3 anexos (png, pdf, excalidraw); clientes `vegapunk`, `athena`, `antigo` (revogado) | anexos, configurações |
| `TAXONOMY`: 11 áreas do `Vegapunk/CONTRATO.md` § 7 | propriedades (CA7) |

## Contrato assumido (para os tickets KB-* do backend)

A spec da API lista as rotas, mas não os corpos. Este cliente fixa as formas abaixo; se o backend divergir, o ajuste é
aqui (e nos testes deste diretório), não nos componentes:

- Base `/api/v1`; JSON em snake_case; datas ISO 8601 UTC; ids string.
- `If-Match: "<número da revisão>"`; 409 → `{"detail": {"message": "...", "current": NoteRevision}}`; sem `If-Match` → 428.
- 422 no formato do FastAPI (`detail: [{loc, msg, type}]`), com mensagens em pt-BR; `loc` do CONTRATO: `slug`, `area`,
  `subarea`, `frontmatter.<campo>`.
- `If-Match` só em escrita sobre nota existente (PATCH, DELETE, move, rename, restore, unarchive); criação de nota, pastas,
  bibliotecas, clientes e importação não levam o cabeçalho.
- `PATCH /notes/{id}` com `{...campos, save: SaveOption}`; `DELETE /notes/{id}` arquiva e devolve a nota;
  `POST /notes/{id}/unarchive` desarquiva (proposta deste ticket: a spec diz "desarquivar" sem fixar a rota).
- `GET /notes` sem `status` → só `ativa`; `status=arquivada` lista as arquivadas.
- `POST /notes/{id}/rename` com `dry_run` devolve `{note, updated_links, affected_notes, dry_run}` sem gravar.
- `GET /notes` → `{items, total}`; `GET /notes/{id}/links` → `{outgoing}`; `GET /notes/{id}/backlinks` → `{backlinks, mentions}`;
  `GET /links/resolve?library_id&target`; `GET /graph/local?note_id&depth`; `GET /graph?library_id&area&tag`.
- `GET /attachments/{id}` devolve o conteúdo (com `nosniff`); a lista em `GET /attachments` traz `used_by`.
- `POST /import/markdown` multipart (`library_id`, `folder_id`, `files[]`, `attachments[]`) → `ImportReport`.
- `POST /export` com `{library_id?}` → zip com `Content-Disposition`.
- No mock, `content_hash` e `sha256` são hashes falsos deterministas (FNV-1a), não sha256 real; o zip da exportação é texto.
