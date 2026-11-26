/**
 * Tipos da API v1 do Biblo (spec `FEAT_BIBLO_CONHECIMENTO_NO_BANCO` § 3.1–§ 3.3).
 *
 * Os nomes dos campos seguem o JSON do FastAPI (snake_case): o cliente não traduz nomes,
 * então o que está aqui é o que trafega. Datas são strings ISO 8601 em UTC.
 */

export type Id = string;
export type IsoDateTime = string;

// --- Enumerações do contrato -------------------------------------------------------------

export const NOTE_STATUSES = ["ativa", "arquivada"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

export const REVISION_AUTHORS = ["humano", "vegapunk", "importacao", "sistema"] as const;
export type RevisionAuthor = (typeof REVISION_AUTHORS)[number];

/** § 3.3: cada opção de salvamento gera um tipo. Só `autosave` é compactável. */
export const REVISION_TYPES = ["autosave", "manual", "nomeada", "restauracao", "entrega"] as const;
export type RevisionType = (typeof REVISION_TYPES)[number];

export const CLIENT_SCOPES = ["ler", "publicar", "escrever"] as const;
export type ClientScope = (typeof CLIENT_SCOPES)[number];

export const DELIVERY_TYPES = ["criar", "revisar"] as const;
export type DeliveryType = (typeof DELIVERY_TYPES)[number];

/** Campos obrigatórios do frontmatter (CONTRATO § 6). */
export const REQUIRED_FRONTMATTER = ["id_criacao", "tipo", "fontes", "tags"] as const;
export const NOTE_KINDS = ["literatura", "permanente", "moc", "rascunho"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/** Limite por anexo (decisão K1). */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

// --- Bibliotecas, pastas e árvore --------------------------------------------------------

export interface Library {
  id: Id;
  slug: string;
  name: string;
  description: string;
  /** K3: a `second-brain` valida o CONTRATO; outras bibliotecas podem desligar. */
  validate_contract: boolean;
}

export interface LibraryCreate {
  slug: string;
  name: string;
  description?: string;
  validate_contract?: boolean;
}

export interface Folder {
  id: Id;
  library_id: Id;
  parent_id: Id | null;
  name: string;
  /** Caminho completo dentro da biblioteca, ex.: `knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial`. */
  path: string;
}

export interface FolderCreate {
  library_id: Id;
  parent_id: Id | null;
  name: string;
}

/** Renomear (`name`) e mover (`parent_id`) pasta são o mesmo PATCH. */
export interface FolderUpdate {
  name?: string;
  parent_id?: Id | null;
}

export interface NoteRef {
  id: Id;
  library_id: Id;
  slug: string;
  title: string;
  area: string | null;
  subarea: string | null;
  status: NoteStatus;
}

export interface TreeFolder extends Folder {
  folders: TreeFolder[];
  notes: NoteRef[];
}

export interface LibraryTree {
  library: Library;
  /** Pastas de primeiro nível (ex.: `knowledge`, `recursos`). */
  folders: TreeFolder[];
  /** Notas na raiz da biblioteca (sem pasta). */
  notes: NoteRef[];
}

// --- Notas -------------------------------------------------------------------------------

export type Frontmatter = Record<string, unknown>;

export interface NoteSummary extends NoteRef {
  folder_id: Id | null;
  folder_path: string;
  current_revision: number;
  content_hash: string;
  tags: string[];
  updated_at: IsoDateTime;
  /** Quando foi arquivada (só nas arquivadas; a API devolve `null` nas ativas). */
  archived_at?: IsoDateTime | null;
}

export interface Note extends NoteSummary {
  frontmatter: Frontmatter;
  body: string;
  created_at: IsoDateTime;
  created_by: RevisionAuthor;
  updated_by: RevisionAuthor;
}

export interface NoteListQuery {
  library_id?: Id;
  folder_id?: Id;
  /** Filtro por título ou slug (quick switcher, autocomplete de `[[`). */
  q?: string;
  area?: string;
  subarea?: string;
  tag?: string;
  status?: NoteStatus;
  limit?: number;
  offset?: number;
}

export interface Page<T> {
  items: T[];
  total: number;
}

/** Como a escrita entra no histórico (§ 3.3). `restauracao` e `entrega` não são escolhidas aqui. */
export type SaveOption =
  | { type: "autosave" }
  | { type: "manual"; message?: string }
  | { type: "nomeada"; label: string; message?: string };

export interface NoteCreate {
  library_id: Id;
  folder_id: Id | null;
  slug: string;
  title: string;
  area?: string | null;
  subarea?: string | null;
  frontmatter: Frontmatter;
  body: string;
  save?: SaveOption;
}

export interface NotePatch {
  title?: string;
  area?: string | null;
  subarea?: string | null;
  frontmatter?: Frontmatter;
  body?: string;
}

export interface RenameInput {
  slug: string;
  title?: string;
  /** true: só calcula os links afetados (diálogo do CA5 do editor), sem gravar. */
  dry_run?: boolean;
}

/** Impacto de mover a nota para outra biblioteca (`POST /notes/{id}/move` com `library_id`). */
export interface MoveImpact {
  /** Notas da biblioteca de origem que citam esta e ficam com o link sem destino. */
  backlinks_lost: Array<{ id: Id; title: string }>;
  /** Links desta nota que não acham destino na biblioteca nova. */
  unresolved_after: string[];
  attachments_moved: string[];
  /** Anexos usados também por outra nota: bloqueiam o move. */
  attachments_shared: string[];
  /** Já existe anexo de mesmo nome na biblioteca de destino: bloqueia o move. */
  attachments_conflict: string[];
  /** Entregas do Vegapunk ligadas à nota: bloqueiam o move (o registro fica preso à origem). */
  deliveries: number;
  contract_errors: Array<{ loc: Array<string | number>; msg: string }>;
}

export interface MoveInput {
  folder_id: Id | null;
  /** Outra biblioteca; omitido = mover de pasta na mesma. */
  library_id?: Id;
}

export interface LibraryUpdate {
  name?: string;
  description?: string;
}

export interface RenameResult {
  /** Em `dry_run`, a nota como está (sem mudança). */
  note: Note;
  updated_links: number;
  affected_notes: NoteRef[];
  dry_run: boolean;
}

// --- Revisões ----------------------------------------------------------------------------

export interface RevisionSummary {
  id: Id;
  note_id: Id;
  number: number;
  author: RevisionAuthor;
  type: RevisionType;
  label: string | null;
  message: string | null;
  created_at: IsoDateTime;
}

export interface NoteRevision extends RevisionSummary {
  body: string;
  frontmatter: Frontmatter;
}

export type DiffOp = "equal" | "add" | "remove";

export interface DiffLine {
  op: DiffOp;
  old_line: number | null;
  new_line: number | null;
  text: string;
}

export interface FrontmatterChange {
  key: string;
  before: unknown;
  after: unknown;
}

export interface NoteDiff {
  note_id: Id;
  /** Números de revisão comparados. */
  from: number;
  to: number;
  lines: DiffLine[];
  frontmatter_changes: FrontmatterChange[];
}

// --- Anexos e tags -----------------------------------------------------------------------

export interface Attachment {
  id: Id;
  library_id: Id;
  /** Pasta do anexo; `null` = raiz da biblioteca (uploads pela tela). */
  folder_id: Id | null;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  origin: string;
  created_at: IsoDateTime;
  used_by: NoteRef[];
}

export interface AttachmentQuery {
  library_id?: Id;
  q?: string;
  note_id?: Id;
  /** Página (padrão do servidor 500, máximo 2000), mais novos primeiro. */
  limit?: number;
  offset?: number;
}

export interface TagCount {
  name: string;
  count: number;
}

// --- Links, backlinks e grafo ------------------------------------------------------------

export interface OutgoingLink {
  /** Alvo como escrito no wikilink, sem `#seção` e `|apelido`. */
  target_key: string;
  section: string | null;
  alias: string | null;
  /** Nulo quando o link está quebrado. */
  target_note_id: Id | null;
  target_title: string | null;
}

export interface Backlink {
  note: NoteRef;
  /** Linha onde o link aparece, para o painel mostrar contexto. */
  snippet: string;
}

export interface Mention {
  note: NoteRef;
  snippet: string;
}

export interface NoteLinks {
  note_id: Id;
  outgoing: OutgoingLink[];
}

export interface NoteBacklinks {
  note_id: Id;
  backlinks: Backlink[];
  /** Notas que citam o título sem linkar (para o botão "linkar"). */
  mentions: Mention[];
}

export interface LinkResolution {
  target: string;
  note_id: Id | null;
}

export interface GraphNodeV1 {
  /** `note:<id>` para nota existente, `missing:<chave>` para link quebrado. */
  id: string;
  note_id: Id | null;
  title: string;
  library_id: Id | null;
  area: string | null;
  subarea: string | null;
  tags: string[];
  unresolved: boolean;
  is_center: boolean;
}

export interface GraphEdgeV1 {
  source: string;
  target: string;
}

export interface GraphV1 {
  center: string | null;
  depth: number | null;
  nodes: GraphNodeV1[];
  edges: GraphEdgeV1[];
  /** Grafo global: notas que casam com os filtros, antes do corte por `limit` (D7). */
  total_notes?: number;
  /** Grafo global: o servidor cortou nas `limit` notas mais ligadas. */
  truncated?: boolean;
}

export interface GlobalGraphQuery {
  library_id?: Id;
  area?: string;
  tag?: string;
  /** Máximo de notas (as mais ligadas); padrão do servidor 2000. */
  limit?: number;
}

// --- Busca -------------------------------------------------------------------------------

export interface SearchQuery {
  q: string;
  /** Slug ou id da biblioteca. */
  library?: string;
  area?: string;
  subarea?: string;
  limit?: number;
  /** `hybrid` soma a busca por significado quando o servidor tem embeddings (KB-D10); o padrão é `text`. */
  mode?: "text" | "hybrid";
}

/** Nota que casou com a busca (`services/notes_search.py`); `snippet` é o trecho já truncado. */
export interface NoteSearchHit {
  id: Id;
  library_id: Id;
  slug: string;
  title: string;
  area: string | null;
  subarea: string | null;
  snippet: string;
  updated_at: IsoDateTime;
}

/** Resposta de `GET /api/v1/search`. `mode` diz a busca que de fato rodou (`hybrid` cai para `text` sem embeddings). */
export interface SearchResult {
  mode: "text" | "hybrid";
  items: NoteSearchHit[];
  total: number;
}

// --- Entregas do Vegapunk ----------------------------------------------------------------

export interface DeliveryDestination {
  library_id: Id;
  folder_id: Id | null;
  folder_path: string;
  area: string | null;
  subarea: string | null;
}

export interface DeliverySource {
  url: string | null;
  title: string | null;
  kind: string | null;
}

export interface Delivery {
  id: Id;
  client: string;
  idempotency_key: string;
  type: DeliveryType;
  destination: DeliveryDestination;
  note_id: Id;
  revision_id: Id;
  revision_number: number;
  /** Revisão anterior à entrega (`revisar`); "Desfazer" restaura esta. Nula em `criar`. */
  previous_revision_id: Id | null;
  source: DeliverySource;
  created_at: IsoDateTime;
}

export interface DeliveryQuery {
  library_id?: Id;
  client?: string;
  limit?: number;
}

// --- Taxonomia ---------------------------------------------------------------------------

export interface TaxonomySubarea {
  code: string;
  name: string;
}

export interface TaxonomyArea {
  code: string;
  name: string;
  subareas: TaxonomySubarea[];
}

export interface Taxonomy {
  areas: TaxonomyArea[];
}

// --- Importação e exportação -------------------------------------------------------------

export interface MarkdownImportInput {
  library_id: Id;
  folder_id: Id | null;
  /** Arquivos `.md` (um ou vários). */
  files: File[];
  /** Anexos referenciados pelos `.md` (`![[nome]]`). */
  attachments?: File[];
}

export interface ImportReport {
  created: NoteRef[];
  attachments: Attachment[];
  broken_links: Array<{ note_id: Id; target: string }>;
  errors: Array<{ file: string; message: string }>;
}

export interface ExportInput {
  library_id?: Id;
}

export interface ExportFile {
  blob: Blob;
  filename: string;
}

// --- Clientes de serviço -----------------------------------------------------------------

export interface ApiClient {
  id: Id;
  name: string;
  scopes: ClientScope[];
  active: boolean;
  created_at: IsoDateTime;
  last_used_at: IsoDateTime | null;
}

export interface ApiClientCreate {
  name: string;
  scopes: ClientScope[];
}

/** O token em claro só existe nesta resposta (spec do editor § 8). */
export interface ApiClientCreated {
  client: ApiClient;
  token: string;
}
