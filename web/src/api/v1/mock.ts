/**
 * Mock server da API v1 em memória, servido por um `fetch` injetável (sem rede, sem msw).
 *
 *   const mock = createMockApi();                 // estado novo a partir de createFixtures()
 *   const api = createApiV1({ fetch: mock.fetch });
 *
 * Reproduz o contrato da spec `FEAT_BIBLO_CONHECIMENTO_NO_BANCO` § 3.2–§ 3.3: revisões por tipo, `If-Match` (409 com
 * a revisão atual, 428 sem cabeçalho), validação do CONTRATO na biblioteca que valida (422 com `loc`), renomear
 * atualizando wikilinks, backlinks/menções, grafo, busca textual, entregas, anexos, importação e clientes.
 * Sessão humana (`/api/session`): `GET` → `{authenticated}`, `POST {token}` → 204 (token certo) / 401 / 422 / 429 com
 * `Retry-After` depois de 5 erros seguidos, `DELETE` → 204. Começa aberta (`authenticated: true`); sem sessão, toda
 * rota da v1 sem `Authorization` responde 401. `mock.session.expire()` simula a expiração; 403 se simula com `failNext`.
 * O 429 do mock é simplificado (5 erros seguidos); o servidor real conta **toda** tentativa de login numa janela de
 * tempo, por IP e no total.
 * POST, PATCH e PUT precisam de `Content-Type: application/json` (ou multipart): sem isso, 415 (DELETE não).
 */
import { createFixtures, revisionId, toRef, type Fixtures } from "./fixtures";
import { parseRevisionTag } from "./helpers";
import {
  NOTE_KINDS,
  REQUIRED_FRONTMATTER,
  type Attachment,
  type Folder,
  type FrontmatterChange,
  type GraphNodeV1,
  type GraphV1,
  type Id,
  type LibraryTree,
  type Note,
  type NoteRevision,
  type RevisionAuthor,
  type RevisionType,
  type SaveOption,
  type NoteSearchHit,
  type TreeFolder,
} from "./types";
import { diffLines, extractTags, fakeSha256, hashText, parseEmbeds, parseWikilinks, splitFrontmatter } from "./wiki";

export interface MockCall {
  method: string;
  /** Caminho depois da base, com a query (ex.: `/notes?library_id=x`). */
  path: string;
  headers: Headers;
  /** JSON já lido, `FormData` em multipart, `undefined` sem corpo. */
  body: any;
}

export interface FailureRule {
  method?: string;
  /** Texto contido no caminho ou expressão regular sobre ele. */
  path?: string | RegExp;
  status: number;
  detail?: unknown;
}

export interface MockApi {
  fetch: typeof fetch;
  /** Estado vivo (mutável) do mock. */
  db: Fixtures;
  calls: MockCall[];
  /** Estado da sessão humana simulada. */
  session: MockSession;
  /** Faz as próximas `times` (padrão 1) requisições que casarem com a regra falharem. */
  failNext(rule: FailureRule, options?: { times?: number }): void;
  reset(): void;
}

export interface MockSession {
  /** Sessão aberta? Pode ser alterado direto nos testes. */
  authenticated: boolean;
  /** Simula a expiração (7 dias) ou um logout em outra aba. */
  expire(): void;
}

export interface MockOptions {
  base?: string;
  sessionUrl?: string;
  seed?: () => Fixtures;
  /** Sessão humana já aberta no início (padrão `true`). */
  authenticated?: boolean;
  /** Token que o login aceita (padrão `"token-de-teste"`). */
  token?: string;
}

/** Paginação de `GET /notes`, igual à do servidor. */
const NOTES_DEFAULT_LIMIT = 100;
const NOTES_MAX_LIMIT = 1000;

/** Erros de login seguidos antes do 429, e a espera anunciada em `Retry-After`. */
const MOCK_LOGIN_MAX_FAILURES = 5;
const MOCK_LOGIN_RETRY_AFTER = 60;

class HttpError extends Error {
  constructor(
    public status: number,
    public detail: unknown,
  ) {
    super(typeof detail === "string" ? detail : `HTTP ${status}`);
  }
}

const SLUG_RE = /^\d{4}-\d{2}-\d{2}_[A-Z]+_[A-Z]+_(CORE|SUPPORT|TEMP)_[a-z0-9]+(?:-[a-z0-9]+)*_v\d{2}$/;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

async function readText(blob: Blob): Promise<string> {
  if (typeof blob.text === "function") return blob.text();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsText(blob);
  });
}

export function createMockApi(options: MockOptions = {}): MockApi {
  const base = options.base ?? "/api/v1";
  const sessionUrl = options.sessionUrl ?? "/api/session";
  const seed = options.seed ?? createFixtures;
  const sessionToken = options.token ?? "token-de-teste";
  const session: MockSession = {
    authenticated: options.authenticated ?? true,
    expire() {
      session.authenticated = false;
    },
  };
  let loginFailures = 0;
  let db = seed();
  let seq = 0;
  const failures: Array<FailureRule & { left: number }> = [];
  const calls: MockCall[] = [];

  const now = () => new Date(Date.UTC(2026, 10, 4, 12) + seq * 60_000).toISOString();
  const nextId = (kind: string) => `mock-${kind}-${++seq}`;

  // --- consultas ---------------------------------------------------------------------------
  const library = (id: Id) => db.libraries.find((l) => l.id === id) ?? fail(404, "Biblioteca não encontrada.");
  const note = (id: Id) => db.notes.find((n) => n.id === id) ?? fail(404, "Nota não encontrada.");
  const folder = (id: Id) => db.folders.find((f) => f.id === id) ?? fail(404, "Pasta não encontrada.");
  const revisionsOf = (noteId: Id) => db.revisions.filter((r) => r.note_id === noteId).sort((a, b) => a.number - b.number);
  const currentRevision = (n: Note) => revisionsOf(n.id).find((r) => r.number === n.current_revision)!;

  function fail(status: number, detail: unknown): never {
    throw new HttpError(status, detail);
  }

  function resolve(libraryId: Id, target: string): Note | null {
    const key = target.replace(/\.md$/, "").trim().toLowerCase();
    const inLibrary = (lib: Id, k: string) => {
      const pool = db.notes.filter((n) => n.library_id === lib && n.status === "ativa");
      return pool.find((n) => n.slug.toLowerCase() === k) ?? pool.find((n) => n.title.toLowerCase() === k) ?? null;
    };
    // Como o servidor: `pasta/nota` resolve pelo último segmento na própria biblioteca.
    const local = inLibrary(libraryId, key) ?? (key.includes("/") ? inLibrary(libraryId, key.split("/").pop()!) : null);
    if (local || !key.includes("/")) return local;
    // Como o servidor: sem destino local, o primeiro segmento como slug de outra biblioteca.
    const other = db.libraries.find((l) => l.slug === key.split("/")[0] && l.id !== libraryId);
    return other ? inLibrary(other.id, key.split("/").pop()!) : null;
  }

  function outgoing(n: Note) {
    return parseWikilinks(n.body).map((l) => {
      const t = resolve(n.library_id, l.target);
      return { target_key: l.target, section: l.section, alias: l.alias, target_note_id: t?.id ?? null, target_title: t?.title ?? null };
    });
  }

  function backlinksOf(target: Note) {
    const out = [];
    for (const n of db.notes) {
      if (n.id === target.id || n.library_id !== target.library_id || n.status !== "ativa") continue;
      const lines = n.body.split("\n");
      for (const l of parseWikilinks(n.body)) {
        if (resolve(n.library_id, l.target)?.id === target.id) {
          out.push({ note: toRef(n), snippet: lines[l.line] });
          break;
        }
      }
    }
    return out;
  }

  function mentionsOf(target: Note, linked: Set<Id>) {
    const title = target.title.toLowerCase();
    const out = [];
    for (const n of db.notes) {
      if (n.id === target.id || linked.has(n.id) || n.library_id !== target.library_id || n.status !== "ativa") continue;
      const line = n.body
        .split("\n")
        .find((x) => x.replace(/!?\[\[[^\]]*\]\]/g, " ").toLowerCase().includes(title));
      if (line) out.push({ note: toRef(n), snippet: line });
    }
    return out;
  }

  // --- validação ---------------------------------------------------------------------------
  interface Draft {
    library_id: Id;
    folder_id: Id | null;
    slug: string;
    title: string;
    area: string | null;
    subarea: string | null;
    frontmatter: Record<string, unknown>;
  }

  function validate(d: Draft, selfId?: Id) {
    const lib = library(d.library_id);
    const errs: Array<{ loc: string[]; msg: string; type: string }> = [];
    const e = (loc: string[], msg: string, type: string) => errs.push({ loc: ["body", ...loc], msg, type });
    if (!d.slug?.trim()) e(["slug"], "O slug é obrigatório.", "missing");
    if (!d.title?.trim()) e(["title"], "O título é obrigatório.", "missing");
    if (d.folder_id) {
      const f = folder(d.folder_id);
      if (f.library_id !== d.library_id) e(["folder_id"], "A pasta é de outra biblioteca.", "value_error");
    }
    if (lib.validate_contract) {
      if (d.slug && !SLUG_RE.test(d.slug))
        e(["slug"], "Slug fora do padrão AAAA-MM-DD_AREA_SUBAREA_TIPO_nome-do-conceito_vNN (CONTRATO § 6).", "contrato.slug");
      const area = d.area ? db.taxonomy.areas.find((a) => a.code === d.area) : undefined;
      if (!d.area) e(["area"], "A área é obrigatória nesta biblioteca.", "contrato.area");
      else if (!area) e(["area"], `Área '${d.area}' não existe na taxonomia.`, "contrato.area");
      if (area) {
        if (!d.subarea) e(["subarea"], "A subárea é obrigatória nesta biblioteca.", "contrato.subarea");
        else if (!area.subareas.some((s) => s.code === d.subarea))
          e(["subarea"], `Subárea '${d.subarea}' não pertence à área '${area.code}'.`, "contrato.subarea");
      }
      for (const k of REQUIRED_FRONTMATTER)
        if (!(k in d.frontmatter)) e(["frontmatter", k], `Campo '${k}' obrigatório no frontmatter (CONTRATO § 6).`, "contrato.frontmatter");
      const tipo = d.frontmatter.tipo;
      if (tipo !== undefined && !(NOTE_KINDS as readonly unknown[]).includes(tipo))
        e(["frontmatter", "tipo"], `Tipo '${String(tipo)}' inválido: use ${NOTE_KINDS.join(", ")}.`, "contrato.frontmatter");
    }
    if (errs.length) fail(422, errs);
    const dup = db.notes.find(
      (n) => n.id !== selfId && n.library_id === d.library_id && n.folder_id === d.folder_id && n.slug === d.slug,
    );
    if (dup) fail(409, { message: `Já existe uma nota '${d.slug}' nesta pasta.`, current: null });
  }

  // --- escrita -----------------------------------------------------------------------------
  function checkActive(n: Note) {
    if (n.status === "arquivada") fail(409, { message: "Operação recusada: nota arquivada. Desarquive antes de editar.", current: currentRevision(n) });
  }

  function checkIfMatch(n: Note, headers: Headers) {
    const raw = headers.get("If-Match");
    if (raw === null) fail(428, "Escrita sem If-Match.");
    if (parseRevisionTag(raw) !== n.current_revision)
      fail(409, { message: "A nota mudou desde que foi aberta.", current: currentRevision(n) });
  }

  function addRevision(
    n: Note,
    author: RevisionAuthor,
    type: RevisionType,
    extra: { label?: string | null; message?: string | null } = {},
  ): NoteRevision {
    const number = n.current_revision + 1;
    const rev: NoteRevision = {
      id: revisionId(n.id, number),
      note_id: n.id,
      number,
      author,
      type,
      label: extra.label ?? null,
      message: extra.message ?? null,
      created_at: now(),
      body: n.body,
      frontmatter: structuredClone(n.frontmatter),
    };
    seq++;
    db.revisions.push(rev);
    n.current_revision = number;
    n.content_hash = hashText(n.body);
    n.tags = extractTags(n.frontmatter, n.body);
    n.updated_at = rev.created_at;
    n.updated_by = author;
    return rev;
  }

  function saveMeta(save: SaveOption | undefined): { type: RevisionType; label?: string; message?: string } {
    if (!save) return { type: "manual" };
    if (!["autosave", "manual", "nomeada"].includes(save.type)) fail(422, [{ loc: ["body", "save", "type"], msg: "Tipo de salvamento inválido.", type: "value_error" }]);
    if (save.type === "nomeada" && !save.label?.trim())
      fail(422, [{ loc: ["body", "save", "label"], msg: "Salvar versão exige um rótulo.", type: "missing" }]);
    return {
      type: save.type,
      label: save.type === "nomeada" ? save.label : undefined,
      message: save.type === "autosave" ? undefined : save.message,
    };
  }

  function folderPath(parentId: Id | null, name: string) {
    return parentId ? `${folder(parentId).path}/${name}` : name;
  }

  function createNote(input: {
    library_id: Id;
    folder_id: Id | null;
    slug: string;
    title: string;
    area?: string | null;
    subarea?: string | null;
    frontmatter?: Record<string, unknown>;
    body?: string;
    save?: SaveOption;
  }, author: RevisionAuthor = "humano"): Note {
    const draft: Draft = {
      library_id: input.library_id,
      folder_id: input.folder_id ?? null,
      slug: input.slug,
      title: input.title,
      area: input.area ?? null,
      subarea: input.subarea ?? null,
      frontmatter: input.frontmatter ?? {},
    };
    validate(draft);
    const meta = saveMeta(input.save);
    const at = now();
    const n: Note = {
      id: nextId("note"),
      ...draft,
      folder_path: draft.folder_id ? folder(draft.folder_id).path : "",
      status: "ativa",
      current_revision: 0,
      content_hash: "",
      tags: [],
      updated_at: at,
      body: input.body ?? "",
      created_at: at,
      created_by: author,
      updated_by: author,
    };
    db.notes.push(n);
    addRevision(n, author, meta.type, meta);
    return n;
  }

  // --- árvore e grafo ----------------------------------------------------------------------
  function tree(libId: Id): LibraryTree {
    const lib = library(libId);
    const notesIn = (fid: Id | null) =>
      db.notes
        .filter((n) => n.library_id === libId && n.folder_id === fid && n.status === "ativa")
        .sort((a, b) => a.title.localeCompare(b.title))
        .map(toRef);
    const build = (parent: Id | null): TreeFolder[] =>
      db.folders
        .filter((f) => f.library_id === libId && f.parent_id === parent)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((f) => ({ ...f, folders: build(f.id), notes: notesIn(f.id) }));
    return { library: lib, folders: build(null), notes: notesIn(null) };
  }

  function graphOf(included: Note[], centerId: Id | null, depth: number | null): GraphV1 {
    const ids = new Set(included.map((n) => n.id));
    const nodes = new Map<string, GraphNodeV1>();
    const edges: GraphV1["edges"] = [];
    for (const n of included)
      nodes.set(`note:${n.id}`, {
        id: `note:${n.id}`,
        note_id: n.id,
        title: n.title,
        library_id: n.library_id,
        area: n.area,
        subarea: n.subarea,
        tags: n.tags,
        unresolved: false,
        is_center: n.id === centerId,
      });
    const seen = new Set<string>();
    for (const n of included) {
      for (const l of outgoing(n)) {
        let target: string;
        if (l.target_note_id) {
          if (!ids.has(l.target_note_id) || l.target_note_id === n.id) continue;
          target = `note:${l.target_note_id}`;
        } else {
          target = `missing:${l.target_key}`;
          if (!nodes.has(target))
            nodes.set(target, {
              id: target,
              note_id: null,
              title: l.target_key,
              library_id: n.library_id,
              area: null,
              subarea: null,
              tags: [],
              unresolved: true,
              is_center: false,
            });
        }
        const key = `note:${n.id}->${target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ source: `note:${n.id}`, target });
      }
    }
    return { center: centerId ? `note:${centerId}` : null, depth, nodes: [...nodes.values()], edges };
  }

  function localGraph(centerId: Id, depth: number): GraphV1 {
    const center = note(centerId);
    const reached = new Map<Id, Note>([[center.id, center]]);
    let frontier = [center];
    for (let d = 0; d < depth; d++) {
      const next: Note[] = [];
      for (const n of frontier) {
        const neighbours = [
          ...outgoing(n).flatMap((l) => (l.target_note_id ? [note(l.target_note_id)] : [])),
          ...backlinksOf(n).map((b) => note(b.note.id)),
        ];
        for (const m of neighbours)
          if (!reached.has(m.id)) {
            reached.set(m.id, m);
            next.push(m);
          }
      }
      frontier = next;
    }
    return graphOf([...reached.values()], center.id, depth);
  }

  // --- busca -------------------------------------------------------------------------------
  function search(params: URLSearchParams): NoteSearchHit[] {
    const q = (params.get("q") ?? "").trim().toLowerCase();
    if (!q) return [];
    const library = params.get("library");
    const hits: Array<NoteSearchHit & { score: number }> = [];
    for (const n of db.notes) {
      if (n.status !== "ativa") continue;
      if (library && n.library_id !== library && db.libraries.find((l) => l.id === n.library_id)?.slug !== library) continue;
      if (params.get("area") && n.area !== params.get("area")) continue;
      if (params.get("subarea") && n.subarea !== params.get("subarea")) continue;
      let snippet = "";
      let score = n.title.toLowerCase().includes(q) ? 2 : 0;
      for (const line of n.body.split("\n")) {
        const count = line.toLowerCase().split(q).length - 1;
        if (count && !snippet) snippet = line;
        score += count;
      }
      if (!score) continue;
      hits.push({
        id: n.id,
        library_id: n.library_id,
        slug: n.slug,
        title: n.title,
        area: n.area,
        subarea: n.subarea,
        snippet: snippet || n.title,
        updated_at: n.updated_at,
        score,
      });
    }
    hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    return hits.slice(0, Number(params.get("limit") ?? 10)).map(({ score: _s, ...hit }) => hit);
  }

  // --- anexos ------------------------------------------------------------------------------
  function usedBy(a: Pick<Attachment, "library_id" | "name">) {
    return db.notes.filter((n) => n.library_id === a.library_id && parseEmbeds(n.body).includes(a.name)).map(toRef);
  }

  async function addAttachment(file: File, libraryId: Id, origin: string, name?: string): Promise<Attachment> {
    library(libraryId);
    const text = await readText(file);
    const att: Attachment = {
      id: nextId("att"),
      library_id: libraryId,
      folder_id: null,
      name: name ?? file.name,
      mime: file.type || "application/octet-stream",
      size: file.size,
      sha256: fakeSha256(text),
      origin,
      created_at: now(),
      used_by: [],
    };
    db.attachments.push(att);
    db.attachmentContents[att.id] = text;
    return att;
  }

  // --- roteador ----------------------------------------------------------------------------
  async function route(method: string, path: string, params: URLSearchParams, headers: Headers, body: unknown): Promise<Response> {
    const p = path.split("/").filter(Boolean).map(decodeURIComponent);
    const b = (body ?? {}) as Record<string, any>;
    const is = (m: string, ...shape: Array<string | null>) =>
      method === m && p.length === shape.length && shape.every((s, i) => s === null || s === p[i]);

    // bibliotecas
    if (is("GET", "libraries")) return json(db.libraries);
    if (is("POST", "libraries")) {
      if (db.libraries.some((l) => l.slug === b.slug)) fail(409, "Já existe uma biblioteca com esse slug.");
      const lib = { id: nextId("lib"), slug: b.slug, name: b.name, description: b.description ?? "", validate_contract: !!b.validate_contract };
      db.libraries.push(lib);
      return json(lib, 201);
    }
    if (is("GET", "libraries", null)) return json(library(p[1]));
    if (is("PATCH", "libraries", null)) {
      const lib = library(p[1]);
      if ("slug" in b) fail(422, [{ loc: ["body", "slug"], msg: "Extra inputs are not permitted", type: "extra_forbidden" }]);
      if (b.name !== undefined) {
        if (!String(b.name).trim()) fail(422, [{ loc: ["body", "name"], msg: "O nome é obrigatório.", type: "missing" }]);
        lib.name = String(b.name).trim();
      }
      if (b.description !== undefined) lib.description = String(b.description);
      return json(lib);
    }
    if (is("GET", "libraries", null, "tree")) return json(tree(p[1]));

    // pastas
    if (is("GET", "folders")) return json(db.folders.filter((f) => !params.get("library_id") || f.library_id === params.get("library_id")));
    if (is("POST", "folders")) {
      library(b.library_id);
      const parent = b.parent_id ?? null;
      if (!String(b.name ?? "").trim()) fail(422, [{ loc: ["body", "name"], msg: "O nome é obrigatório.", type: "missing" }]);
      if (db.folders.some((f) => f.library_id === b.library_id && f.parent_id === parent && f.name === b.name))
        fail(409, "Já existe uma pasta com esse nome.");
      const f: Folder = { id: nextId("fld"), library_id: b.library_id, parent_id: parent, name: b.name, path: folderPath(parent, b.name) };
      db.folders.push(f);
      return json(f, 201);
    }
    if (is("PATCH", "folders", null)) {
      const f = folder(p[1]);
      const name = b.name ?? f.name;
      const parent = "parent_id" in b ? b.parent_id : f.parent_id;
      if (db.folders.some((x) => x.id !== f.id && x.library_id === f.library_id && x.parent_id === parent && x.name === name))
        fail(409, "Já existe uma pasta com esse nome.");
      const oldPath = f.path;
      f.name = name;
      f.parent_id = parent;
      f.path = folderPath(parent, name);
      for (const x of db.folders)
        if (x.library_id === f.library_id && x.path.startsWith(`${oldPath}/`)) x.path = f.path + x.path.slice(oldPath.length);
      for (const n of db.notes) if (n.folder_id) n.folder_path = folder(n.folder_id).path;
      return json(f);
    }
    if (is("DELETE", "folders", null)) {
      const f = folder(p[1]);
      if (params.get("recursive") === "true") {
        const tree = db.folders.filter((x) => x.library_id === f.library_id && (x.id === f.id || x.path.startsWith(`${f.path}/`)));
        const ids = new Set(tree.map((x) => x.id));
        const notes = db.notes.filter((n) => n.folder_id && ids.has(n.folder_id)).length;
        const atts = db.attachments.filter((a) => a.folder_id && ids.has(a.folder_id)).length;
        const held = [
          notes && `${notes} ${notes === 1 ? "nota (mesmo arquivada)" : "notas (mesmo arquivadas)"}`,
          atts && `${atts} ${atts === 1 ? "anexo" : "anexos"}`,
        ].filter(Boolean);
        if (held.length) fail(409, `A pasta tem ${held.join(", ")}. Mova ou apague o conteúdo antes; nada foi alterado.`);
        db.folders = db.folders.filter((x) => !ids.has(x.id));
        return json(null, 204);
      }
      if (db.folders.some((x) => x.parent_id === f.id) || db.notes.some((n) => n.folder_id === f.id))
        fail(409, "A pasta não está vazia.");
      db.folders = db.folders.filter((x) => x.id !== f.id);
      return json(null, 204);
    }

    // notas
    if (is("GET", "notes")) {
      let items = db.notes.filter((n) => {
        const q = params.get("q")?.toLowerCase();
        return (
          (!params.get("library_id") || n.library_id === params.get("library_id")) &&
          (!params.get("folder_id") || n.folder_id === params.get("folder_id")) &&
          (!params.get("area") || n.area === params.get("area")) &&
          (!params.get("subarea") || n.subarea === params.get("subarea")) &&
          (!params.get("tag") || n.tags.includes(params.get("tag")!)) &&
          n.status === (params.get("status") || "ativa") &&
          (!q || n.title.toLowerCase().includes(q) || n.slug.toLowerCase().includes(q))
        );
      });
      // Igual ao servidor (KB-T03): `limit` padrão 100, de 1 a 1000; `offset` ≥ 0; fora disso, 422 de query.
      const limit = params.get("limit") ? Number(params.get("limit")) : NOTES_DEFAULT_LIMIT;
      const offset = params.get("offset") ? Number(params.get("offset")) : 0;
      if (!Number.isInteger(limit) || limit < 1 || limit > NOTES_MAX_LIMIT)
        fail(422, [{ loc: ["query", "limit"], msg: `Input should be between 1 and ${NOTES_MAX_LIMIT}`, type: "less_than_equal" }]);
      if (!Number.isInteger(offset) || offset < 0)
        fail(422, [{ loc: ["query", "offset"], msg: "Input should be greater than or equal to 0", type: "greater_than_equal" }]);
      const total = items.length;
      items = items.slice(offset, offset + limit);
      return json({ items: items.map(({ body, frontmatter, created_at, created_by, updated_by, ...s }) => s), total });
    }
    if (is("POST", "notes")) return json(createNote(b as Parameters<typeof createNote>[0]), 201);
    if (is("GET", "notes", null)) return json(note(p[1]));
    if (is("PATCH", "notes", null)) {
      const n = note(p[1]);
      checkIfMatch(n, headers);
      checkActive(n);
      const meta = saveMeta(b.save);
      const next = { ...n, ...pick(b, ["title", "area", "subarea", "frontmatter", "body"]) };
      validate(next, n.id);
      Object.assign(n, pick(b, ["title", "area", "subarea", "frontmatter", "body"]));
      addRevision(n, "humano", meta.type, meta);
      return json(n);
    }
    if (is("DELETE", "notes", null)) {
      const n = note(p[1]);
      checkIfMatch(n, headers);
      checkActive(n);
      n.status = "arquivada";
      n.archived_at = new Date().toISOString();
      addRevision(n, "humano", "manual", { message: "Nota arquivada" });
      return json(n);
    }
    if (is("POST", "notes", null, "move")) {
      const n = note(p[1]);
      const toLib: Id = b.library_id ?? n.library_id;
      if (toLib !== n.library_id) {
        library(toLib);
        const impact = {
          backlinks_lost: backlinksOf(n).map((x) => ({ id: x.note.id, title: x.note.title })),
          unresolved_after: parseWikilinks(n.body).map((l) => l.target).filter((t) => !resolve(toLib, t)),
          attachments_moved: [] as string[],
          attachments_shared: [] as string[],
          attachments_conflict: [] as string[],
          deliveries: 0,
          contract_errors: [] as Array<{ loc: string[]; msg: string }>,
        };
        if (b.dry_run) return json({ impact });
        checkIfMatch(n, headers);
        checkActive(n);
        const target = b.folder_id ?? null;
        validate({ ...n, library_id: toLib, folder_id: target }, n.id);
        n.library_id = toLib;
        n.folder_id = target;
        n.folder_path = target ? folder(target).path : "";
        addRevision(n, "humano", "manual", { message: `Movida para ${library(toLib).slug}/${n.folder_path}` });
        return json({ ...n, impact });
      }
      if (b.dry_run) return json({ impact: null });
      checkIfMatch(n, headers);
      checkActive(n);
      const target = b.folder_id ?? null;
      validate({ ...n, folder_id: target }, n.id);
      n.folder_id = target;
      n.folder_path = target ? folder(target).path : "";
      addRevision(n, "humano", "manual", { message: `Movida para ${n.folder_path || "/"}` });
      return json(n);
    }
    if (is("POST", "notes", null, "unarchive")) {
      const n = note(p[1]);
      checkIfMatch(n, headers);
      if (n.status !== "arquivada") fail(409, { message: "A nota não está arquivada.", current: currentRevision(n) });
      n.status = "ativa";
      n.archived_at = null;
      addRevision(n, "humano", "manual", { message: "Nota desarquivada" });
      return json(n);
    }
    if (is("POST", "notes", null, "rename")) {
      const n = note(p[1]);
      checkIfMatch(n, headers);
      checkActive(n);
      const newSlug: string = b.slug;
      const newTitle: string = b.title ?? n.title;
      validate({ ...n, slug: newSlug, title: newTitle }, n.id);
      const keys = new Set([n.slug.toLowerCase(), ...(newTitle !== n.title ? [n.title.toLowerCase()] : [])]);
      const affected: Note[] = [];
      let count = 0;
      for (const m of db.notes) {
        // KB § 12: rename não reescreve notas arquivadas (nem as conta no dry_run).
        if (m.id === n.id || m.library_id !== n.library_id || m.status !== "ativa") continue;
        const c = parseWikilinks(m.body).filter((l) => keys.has(l.target.toLowerCase())).length;
        if (c) {
          affected.push(m);
          count += c;
        }
      }
      if (b.dry_run) return json({ note: n, updated_links: count, affected_notes: affected.map(toRef), dry_run: true });
      const oldSlug = n.slug;
      const oldTitle = n.title;
      for (const m of affected) {
        m.body = m.body.replace(/(?<!!)\[\[([^\]|#\n]+)((?:#[^\]|\n]*)?(?:\|[^\]\n]*)?)\]\]/g, (all, target: string, rest: string) => {
          const k = target.trim().toLowerCase();
          if (k === oldSlug.toLowerCase()) return `[[${newSlug}${rest}]]`;
          if (newTitle !== oldTitle && k === oldTitle.toLowerCase()) return `[[${newTitle}${rest}]]`;
          return all;
        });
        addRevision(m, "sistema", "manual", { message: `Links atualizados: ${oldSlug} → ${newSlug}` });
      }
      n.slug = newSlug;
      n.title = newTitle;
      addRevision(n, "humano", "manual", { message: `Renomeada de ${oldSlug}` });
      return json({ note: n, updated_links: count, affected_notes: affected.map(toRef), dry_run: false });
    }

    // revisões
    if (is("GET", "notes", null, "revisions")) {
      note(p[1]);
      return json(revisionsOf(p[1]).map(({ body, frontmatter, ...s }) => s));
    }
    if (is("GET", "revisions", null)) return json(db.revisions.find((r) => r.id === p[1]) ?? fail(404, "Revisão não encontrada."));
    if (is("GET", "notes", null, "diff")) {
      note(p[1]);
      const revs = revisionsOf(p[1]);
      const from = revs.find((r) => r.number === Number(params.get("from")));
      const to = revs.find((r) => r.number === Number(params.get("to")));
      if (!from || !to) fail(404, "Revisão não encontrada.");
      const keys = [...new Set([...Object.keys(from.frontmatter), ...Object.keys(to.frontmatter)])].sort();
      const frontmatter_changes: FrontmatterChange[] = keys
        .filter((k) => JSON.stringify(from.frontmatter[k]) !== JSON.stringify(to.frontmatter[k]))
        .map((k) => ({ key: k, before: from.frontmatter[k] ?? null, after: to.frontmatter[k] ?? null }));
      return json({ note_id: p[1], from: from.number, to: to.number, lines: diffLines(from.body, to.body), frontmatter_changes });
    }
    if (is("POST", "notes", null, "restore", null)) {
      const n = note(p[1]);
      checkIfMatch(n, headers);
      const r = revisionsOf(n.id).find((x) => x.id === p[3]) ?? fail(404, "Revisão não encontrada.");
      n.body = r.body;
      n.frontmatter = structuredClone(r.frontmatter);
      addRevision(n, "humano", "restauracao", { label: `Restaurada da v${r.number}` });
      return json(n);
    }

    // links e grafo
    if (is("GET", "notes", null, "links")) return json({ note_id: p[1], outgoing: outgoing(note(p[1])) });
    if (is("GET", "notes", null, "backlinks")) {
      const n = note(p[1]);
      const backlinks = backlinksOf(n);
      return json({ note_id: n.id, backlinks, mentions: mentionsOf(n, new Set(backlinks.map((x) => x.note.id))) });
    }
    if (is("GET", "links", "resolve")) {
      const target = params.get("target") ?? "";
      return json({ target, note_id: resolve(params.get("library_id") ?? "", target)?.id ?? null });
    }
    if (is("GET", "graph", "local")) return json(localGraph(params.get("note_id") ?? "", Number(params.get("depth") ?? 1)));
    if (is("GET", "graph")) {
      const included = db.notes.filter(
        (n) =>
          n.status === "ativa" &&
          (!params.get("library_id") || n.library_id === params.get("library_id")) &&
          (!params.get("area") || n.area === params.get("area")) &&
          (!params.get("tag") || n.tags.includes(params.get("tag")!)),
      );
      const limit = Number(params.get("limit") ?? 2000);
      // Igual ao servidor (D7): acima de `limit`, ficam as mais ligadas (links de entrada + de saída).
      const degree = (n: Note) => backlinksOf(n).length + parseWikilinks(n.body).length;
      const kept = included.length > limit ? [...included].sort((a, b) => degree(b) - degree(a)).slice(0, limit) : included;
      return json({ ...graphOf(kept, null, null), total_notes: included.length, truncated: included.length > kept.length });
    }

    // tags, busca, taxonomia, entregas
    if (is("GET", "tags")) {
      const counts = new Map<string, number>();
      for (const n of db.notes)
        if (n.status === "ativa" && (!params.get("library_id") || n.library_id === params.get("library_id")))
          for (const t of n.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
      return json([...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)));
    }
    if (is("GET", "search")) {
      const items = search(params);
      return json({ mode: "text", items, total: items.length });
    }
    if (is("GET", "taxonomy")) return json(db.taxonomy);
    if (is("GET", "deliveries")) {
      const list = db.deliveries
        .filter((d) => (!params.get("library_id") || d.destination.library_id === params.get("library_id")) && (!params.get("client") || d.client === params.get("client")))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      return json(list.slice(0, params.get("limit") ? Number(params.get("limit")) : list.length));
    }

    // anexos
    if (is("GET", "attachments")) {
      const q = params.get("q")?.toLowerCase();
      const list = db.attachments
        .map((a) => ({ ...a, used_by: usedBy(a) }))
        .filter(
          (a) =>
            (!params.get("library_id") || a.library_id === params.get("library_id")) &&
            (!q || a.name.toLowerCase().includes(q)) &&
            (!params.get("note_id") || a.used_by.some((n) => n.id === params.get("note_id"))),
        );
      // Igual ao servidor: mais novos primeiro, `limit` padrão 500 e `offset`.
      const limit = Number(params.get("limit") ?? 500);
      const offset = Number(params.get("offset") ?? 0);
      return json([...list].reverse().slice(offset, offset + limit));
    }
    if (is("GET", "attachments", null)) {
      const a = db.attachments.find((x) => x.id === p[1]) ?? fail(404, "Anexo não encontrado.");
      return json(a);
    }
    if (is("GET", "attachments", null, "content")) {
      const a = db.attachments.find((x) => x.id === p[1]) ?? fail(404, "Anexo não encontrado.");
      return new Response(db.attachmentContents[a.id] ?? "", {
        status: 200,
        headers: {
          "Content-Type": a.mime,
          "Content-Disposition": `attachment; filename="${a.name}"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (is("POST", "attachments")) {
      const form = body as FormData;
      const file = form.get("file") as File | null;
      if (!file) fail(422, [{ loc: ["body", "file"], msg: "Arquivo obrigatório.", type: "missing" }]);
      const att = await addAttachment(file, String(form.get("library_id")), "humano", (form.get("name") as string) || undefined);
      return json({ ...att, used_by: usedBy(att) }, 201);
    }

    // importação e exportação
    if (is("POST", "import", "markdown")) {
      const form = body as FormData;
      const libId = String(form.get("library_id"));
      const folderId = (form.get("folder_id") as string | null) || null;
      const report = { created: [] as ReturnType<typeof toRef>[], attachments: [] as Attachment[], broken_links: [] as Array<{ note_id: Id; target: string }>, errors: [] as Array<{ file: string; message: string }> };
      for (const f of form.getAll("attachments") as File[]) report.attachments.push(await addAttachment(f, libId, "importacao"));
      const created: Note[] = [];
      const fPath = folderId ? folder(folderId).path.split("/") : [];
      const area = fPath[1]?.split("_")[0] ?? null;
      const subarea = fPath[2]?.split("_")[0] ?? null;
      for (const f of form.getAll("files") as File[]) {
        const { frontmatter, body: noteBody } = splitFrontmatter(await readText(f));
        const slug = f.name.replace(/\.md$/i, "");
        const title = /^# (.+)$/m.exec(noteBody)?.[1].trim() ?? slug;
        try {
          created.push(createNote({ library_id: libId, folder_id: folderId, slug, title, area, subarea, frontmatter, body: noteBody }, "importacao"));
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          const d = err.detail;
          const message = Array.isArray(d) ? d.map((x: { msg: string }) => x.msg).join("; ") : typeof d === "string" ? d : String((d as { message?: string })?.message ?? err.message);
          report.errors.push({ file: f.name, message });
        }
      }
      for (const n of created) {
        report.created.push(toRef(n));
        for (const l of outgoing(n)) if (!l.target_note_id) report.broken_links.push({ note_id: n.id, target: l.target_key });
      }
      report.attachments = report.attachments.map((a) => ({ ...a, used_by: usedBy(a) }));
      return json(report, 201);
    }
    if (is("POST", "export")) {
      const libId = b.library_id as Id | undefined;
      const lib = libId ? library(libId) : null;
      const files = db.notes
        .filter((n) => !libId || n.library_id === libId)
        .map((n) => `${n.folder_path ? `${n.folder_path}/` : ""}${n.slug}.md`);
      return new Response(`MOCK-ZIP\n${files.join("\n")}\n`, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="biblo-${lib ? lib.slug : "export"}.zip"`,
        },
      });
    }

    // clientes
    if (is("GET", "clients")) return json(db.clients);
    if (is("POST", "clients")) {
      if (!String(b.name ?? "").trim()) fail(422, [{ loc: ["body", "name"], msg: "O nome é obrigatório.", type: "missing" }]);
      const client = { id: nextId("cli"), name: b.name, scopes: b.scopes ?? [], active: true, created_at: now(), last_used_at: null };
      db.clients.push(client);
      return json({ client, token: `biblo_${fakeSha256(`${client.id}:${client.name}`).slice(0, 40)}` }, 201);
    }
    if (is("DELETE", "clients", null)) {
      const c = db.clients.find((x) => x.id === p[1]) ?? fail(404, "Cliente não encontrado.");
      c.active = false;
      return json(null, 204);
    }

    return fail(404, `Rota do mock inexistente: ${method} ${path}`);
  }

  function sessionRoute(method: string, raw: BodyInit | null | undefined): Response {
    if (method === "GET") return json({ authenticated: session.authenticated });
    if (method === "DELETE") {
      session.authenticated = false;
      return json(null, 204);
    }
    if (method !== "POST") return json({ detail: "Method Not Allowed" }, 405);
    let token: unknown = undefined;
    try {
      token = (JSON.parse(typeof raw === "string" ? raw : "") as { token?: unknown }).token;
    } catch {
      /* corpo inválido */
    }
    if (typeof token !== "string" || !token) {
      return json({ detail: [{ loc: ["body", "token"], msg: "Field required", type: "missing" }] }, 422);
    }
    if (loginFailures >= MOCK_LOGIN_MAX_FAILURES) {
      return json({ detail: "Muitas tentativas de login." }, 429, { "Retry-After": String(MOCK_LOGIN_RETRY_AFTER) });
    }
    if (token !== sessionToken) {
      loginFailures++;
      return json({ detail: "Token de sessão inválido." }, 401);
    }
    loginFailures = 0;
    session.authenticated = true;
    return json(null, 204);
  }

  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, "http://mock.local"); // ds-allow-url: base fictícia só para montar a URL
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    // Como o security.py: método inseguro com corpo (POST, PATCH, PUT) exige JSON ou multipart; DELETE e GET não.
    if (
      (method === "POST" || method === "PATCH" || method === "PUT") &&
      !(init.body instanceof FormData) &&
      !/^application\/json\b/.test(headers.get("Content-Type") ?? "")
    ) {
      return json({ detail: "Use Content-Type: application/json." }, 415);
    }
    if (url.pathname === sessionUrl) return sessionRoute(method, init.body);
    if (!url.pathname.startsWith(base)) return json({ detail: "Fora da API v1." }, 404);
    const path = url.pathname.slice(base.length) || "/";
    if (!session.authenticated && !headers.has("Authorization")) return json({ detail: "Sessão inválida." }, 401);
    let body: unknown = undefined;
    if (init.body instanceof FormData) body = init.body;
    else if (typeof init.body === "string" && init.body) body = JSON.parse(init.body);
    calls.push({ method, path: path + url.search, headers, body });

    const rule = failures.find(
      (r) =>
        r.left > 0 &&
        (!r.method || r.method.toUpperCase() === method) &&
        (!r.path || (typeof r.path === "string" ? path.includes(r.path) : r.path.test(path))),
    );
    if (rule) {
      rule.left--;
      return json({ detail: rule.detail ?? `Falha simulada ${rule.status}` }, rule.status);
    }
    try {
      return await route(method, path, url.searchParams, headers, body);
    } catch (err) {
      if (err instanceof HttpError) return json({ detail: err.detail }, err.status);
      throw err;
    }
  };

  return {
    fetch: fetchFn as typeof fetch,
    get db() {
      return db;
    },
    calls,
    session,
    failNext(rule, opts = {}) {
      failures.push({ ...rule, left: opts.times ?? 1 });
    },
    reset() {
      db = seed();
      seq = 0;
      failures.length = 0;
      calls.length = 0;
      session.authenticated = options.authenticated ?? true;
      loginFailures = 0;
    },
  };
}

function pick<T extends object>(obj: T, keys: string[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (k in obj) (out as Record<string, unknown>)[k] = (obj as Record<string, unknown>)[k];
  return out;
}
