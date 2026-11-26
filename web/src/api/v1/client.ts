import { errorFromResponse, PayloadTooLargeError } from "./errors";
import { ifMatch } from "./helpers";
import {
  MAX_ATTACHMENT_BYTES,
  type ApiClient,
  type ApiClientCreate,
  type ApiClientCreated,
  type Attachment,
  type AttachmentQuery,
  type Delivery,
  type DeliveryQuery,
  type ExportFile,
  type ExportInput,
  type Folder,
  type FolderCreate,
  type FolderUpdate,
  type GlobalGraphQuery,
  type GraphV1,
  type Id,
  type ImportReport,
  type Library,
  type LibraryCreate,
  type LibraryUpdate,
  type MoveImpact,
  type MoveInput,
  type LibraryTree,
  type LinkResolution,
  type MarkdownImportInput,
  type Note,
  type NoteBacklinks,
  type NoteCreate,
  type NoteDiff,
  type NoteLinks,
  type NoteListQuery,
  type NotePatch,
  type NoteRevision,
  type NoteSummary,
  type Page,
  type RenameInput,
  type RenameResult,
  type RevisionSummary,
  type SaveOption,
  type SearchQuery,
  type SearchResult,
  type TagCount,
  type Taxonomy,
} from "./types";

export interface ApiV1Options {
  /** Base da API v1. Padrão `/api/v1` (proxy do Vite/nginx). */
  baseUrl?: string;
  /** fetch injetável (testes usam `createMockApi().fetch`). Padrão: `globalThis.fetch` no momento da chamada. */
  fetch?: typeof fetch;
}

export interface SessionClientOptions {
  /** Padrão `/api/session`. */
  url?: string;
  fetch?: typeof fetch;
}

/** Sessão humana: só conferência. Não há login nem logout (a API reconhece o navegador pelo caminho). */
export function createSessionClient(options: SessionClientOptions = {}) {
  const url = options.url ?? "/api/session";
  const doFetch: typeof fetch = (input, init) => (options.fetch ?? globalThis.fetch)(input, init);

  return {
    /** `GET`: o pedido é do humano? Erros de rede/servidor sobem. */
    async check(): Promise<boolean> {
      const res = await doFetch(url, { method: "GET", credentials: "same-origin" });
      if (!res.ok) throw await errorFromResponse(res);
      return Boolean(((await res.json()) as { authenticated?: unknown }).authenticated);
    },
  };
}

export type SessionClient = ReturnType<typeof createSessionClient>;

export interface CallOptions {
  signal?: AbortSignal;
}

type Query = Record<string, string | number | boolean | null | undefined>;

export function toQuery(params: Query = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    qs.append(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

const seg = (id: string) => encodeURIComponent(id);

interface RequestSpec {
  method?: string;
  query?: Query;
  json?: unknown;
  form?: FormData;
  revision?: number;
  signal?: AbortSignal;
}

function filenameFrom(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star) return decodeURIComponent(star[1]);
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  return plain ? plain[1] : fallback;
}

/** Trava de 50 MB por anexo (K1), antes de mandar qualquer byte. */
function checkSize(file: File) {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new PayloadTooLargeError(`"${file.name}" passa de 50 MB.`);
}

/** Cliente tipado da API v1. Crie um por aplicação (ou um por teste, com o mock). */
export function createApiV1(options: ApiV1Options = {}) {
  const base = (options.baseUrl ?? "/api/v1").replace(/\/$/, "");
  const doFetch: typeof fetch = (input, init) => (options.fetch ?? globalThis.fetch)(input, init);
  const sessionClient = createSessionClient({ fetch: doFetch });

  async function send(path: string, spec: RequestSpec = {}): Promise<Response> {
    const headers: Record<string, string> = {};
    let body: BodyInit | undefined;
    if (spec.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(spec.json);
    } else if (spec.form) {
      body = spec.form;
    }
    if (spec.revision !== undefined) headers["If-Match"] = ifMatch(spec.revision);
    const init: RequestInit = {
      method: spec.method ?? "GET",
      credentials: "same-origin",
      headers,
      body,
      signal: spec.signal,
    };
    const url = `${base}${path}${toQuery(spec.query)}`;

    const res = await doFetch(url, init);
    if (!res.ok) throw await errorFromResponse(res, spec.revision ?? null);
    return res;
  }

  async function json<T>(path: string, spec?: RequestSpec): Promise<T> {
    const res = await send(path, spec);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  const post = <T>(path: string, body: unknown, revision?: number) =>
    json<T>(path, { method: "POST", json: body, revision });

  return {
    /** Sessão humana (só conferir). */
    session: sessionClient,

    notes: {
      list: (query: NoteListQuery = {}, opts: CallOptions = {}) =>
        json<Page<NoteSummary>>("/notes", { query: { ...query }, signal: opts.signal }),
      get: (id: Id, opts: CallOptions = {}) => json<Note>(`/notes/${seg(id)}`, { signal: opts.signal }),
      create: (input: NoteCreate) => post<Note>("/notes", input),
      /** Grava uma revisão nova com o tipo de `save` (§ 3.3). 409 → `ConflictError`. */
      update: (id: Id, patch: NotePatch, revision: number, save: SaveOption) =>
        json<Note>(`/notes/${seg(id)}`, { method: "PATCH", json: { ...patch, save }, revision }),
      /** DELETE = arquivar (K4). Apagar de vez não existe na interface. */
      archive: (id: Id, revision: number) => json<Note>(`/notes/${seg(id)}`, { method: "DELETE", revision }),
      /** Volta a nota arquivada para `ativa` (revisão `manual`). 409 se ela não estiver arquivada. */
      unarchive: (id: Id, revision: number) => json<Note>(`/notes/${seg(id)}/unarchive`, { method: "POST", json: {}, revision }),
      move: (id: Id, input: MoveInput, revision: number) => post<Note>(`/notes/${seg(id)}/move`, input, revision),
      /** Prévia do move para outra biblioteca: o impacto, sem gravar (`impact` nulo na mesma biblioteca). */
      movePreview: (id: Id, input: MoveInput, revision: number) =>
        post<{ impact: MoveImpact | null }>(`/notes/${seg(id)}/move`, { ...input, dry_run: true }, revision),
      /** Use `dry_run: true` para o diálogo mostrar a contagem antes de confirmar. */
      rename: (id: Id, input: RenameInput, revision: number) =>
        post<RenameResult>(`/notes/${seg(id)}/rename`, input, revision),
    },

    revisions: {
      list: (noteId: Id, opts: CallOptions = {}) =>
        json<RevisionSummary[]>(`/notes/${seg(noteId)}/revisions`, { signal: opts.signal }),
      get: (revisionId: Id, opts: CallOptions = {}) =>
        json<NoteRevision>(`/revisions/${seg(revisionId)}`, { signal: opts.signal }),
      diff: (noteId: Id, from: number, to: number, opts: CallOptions = {}) =>
        json<NoteDiff>(`/notes/${seg(noteId)}/diff`, { query: { from, to }, signal: opts.signal }),
      /** Cria uma revisão `restauracao` (nunca reescreve o histórico). */
      restore: (noteId: Id, revisionId: Id, revision: number) =>
        json<Note>(`/notes/${seg(noteId)}/restore/${seg(revisionId)}`, { method: "POST", json: {}, revision }),
    },

    folders: {
      list: (libraryId: Id, opts: CallOptions = {}) =>
        json<Folder[]>("/folders", { query: { library_id: libraryId }, signal: opts.signal }),
      create: (input: FolderCreate) => post<Folder>("/folders", input),
      update: (id: Id, input: FolderUpdate) => json<Folder>(`/folders/${seg(id)}`, { method: "PATCH", json: input }),
      /** `recursive`: apaga a árvore de pastas vazias numa transação; com conteúdo dentro, 409 e nada muda. */
      delete: (id: Id, opts: { recursive?: boolean } = {}) =>
        json<void>(`/folders/${seg(id)}`, { method: "DELETE", query: opts.recursive ? { recursive: "true" } : undefined }),
    },

    libraries: {
      list: (opts: CallOptions = {}) => json<Library[]>("/libraries", { signal: opts.signal }),
      get: (id: Id, opts: CallOptions = {}) => json<Library>(`/libraries/${seg(id)}`, { signal: opts.signal }),
      create: (input: LibraryCreate) => post<Library>("/libraries", input),
      /** Nome e descrição; o slug não muda. */
      update: (id: Id, input: LibraryUpdate) => json<Library>(`/libraries/${seg(id)}`, { method: "PATCH", json: input }),
      tree: (id: Id, opts: CallOptions = {}) => json<LibraryTree>(`/libraries/${seg(id)}/tree`, { signal: opts.signal }),
    },

    attachments: {
      list: (query: AttachmentQuery = {}, opts: CallOptions = {}) =>
        json<Attachment[]>("/attachments", { query: { ...query }, signal: opts.signal }),
      async upload(file: File, meta: { library_id: Id; note_id?: Id; name?: string }): Promise<Attachment> {
        checkSize(file);
        const form = new FormData();
        form.append("file", file);
        form.append("library_id", meta.library_id);
        if (meta.note_id) form.append("note_id", meta.note_id);
        if (meta.name) form.append("name", meta.name);
        return json<Attachment>("/attachments", { method: "POST", form });
      },
      /** URL do conteúdo (para `<img src>`, download). Não chama a rede. */
      url: (id: Id) => `${base}/attachments/${seg(id)}/content`,
    },

    tags: {
      list: (query: { library_id?: Id } = {}, opts: CallOptions = {}) =>
        json<TagCount[]>("/tags", { query: { ...query }, signal: opts.signal }),
    },

    links: {
      outgoing: (noteId: Id, opts: CallOptions = {}) =>
        json<NoteLinks>(`/notes/${seg(noteId)}/links`, { signal: opts.signal }),
      backlinks: (noteId: Id, opts: CallOptions = {}) =>
        json<NoteBacklinks>(`/notes/${seg(noteId)}/backlinks`, { signal: opts.signal }),
      /** Resolve só dentro da biblioteca informada (wikilinks não cruzam bibliotecas). */
      resolve: (libraryId: Id, target: string, opts: CallOptions = {}) =>
        json<LinkResolution>("/links/resolve", { query: { library_id: libraryId, target }, signal: opts.signal }),
    },

    graph: {
      local: (noteId: Id, depth: 1 | 2 = 1, opts: CallOptions = {}) =>
        json<GraphV1>("/graph/local", { query: { note_id: noteId, depth }, signal: opts.signal }),
      global: (query: GlobalGraphQuery = {}, opts: CallOptions = {}) =>
        json<GraphV1>("/graph", { query: { ...query }, signal: opts.signal }),
    },

    search: {
      query: (query: SearchQuery, opts: CallOptions = {}) =>
        json<SearchResult>("/search", { query: { ...query }, signal: opts.signal }),
    },

    deliveries: {
      list: (query: DeliveryQuery = {}, opts: CallOptions = {}) =>
        json<Delivery[]>("/deliveries", { query: { ...query }, signal: opts.signal }),
    },

    taxonomy: {
      get: (opts: CallOptions = {}) => json<Taxonomy>("/taxonomy", { signal: opts.signal }),
    },

    async importMarkdown(input: MarkdownImportInput): Promise<ImportReport> {
      for (const f of input.attachments ?? []) checkSize(f);
      const form = new FormData();
      form.append("library_id", input.library_id);
      if (input.folder_id) form.append("folder_id", input.folder_id);
      for (const f of input.files) form.append("files", f);
      for (const f of input.attachments ?? []) form.append("attachments", f);
      return json<ImportReport>("/import/markdown", { method: "POST", form });
    },

    async export(input: ExportInput = {}): Promise<ExportFile> {
      const res = await send("/export", { method: "POST", json: input });
      return { blob: await res.blob(), filename: filenameFrom(res.headers.get("Content-Disposition"), "biblo-export.zip") };
    },

    clients: {
      list: (opts: CallOptions = {}) => json<ApiClient[]>("/clients", { signal: opts.signal }),
      /** O token em claro só vem nesta resposta. */
      create: (input: ApiClientCreate) => post<ApiClientCreated>("/clients", input),
      revoke: (id: Id) => json<void>(`/clients/${seg(id)}`, { method: "DELETE" }),
    },
  };
}

export type ApiV1 = ReturnType<typeof createApiV1>;
