/**
 * Camada caminho -> id sobre a API v1 (KB-T10). A tela continua falando em caminhos
 * (`biblioteca/pasta/arquivo.md`); aqui cada caminho vira o id do banco, montado a partir de
 * `GET /api/v1/libraries/{id}/tree`. Nada toca o disco.
 */
import type { LibraryEntry, LinksInfo, LocalGraphData } from "../types";
import { baseName, joinPath, parentOf, stripExtension } from "../lib/paths";
import { parseNoteText, serializeNote } from "../lib/noteText";
import { ApiError, ConflictError } from "./errorsLegacy";
import { ApiV1Error, type Frontmatter, ConflictError as ConflictErrorV1, type ApiV1, type Library, type LibraryTree, type MoveImpact, type Note, type TreeFolder } from "./v1";

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]))
      : v;

const slugify = (name: string) =>
  name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const notFound = (what: string) => new ApiError(404, `${what} não encontrado.`);

function wrap(err: unknown): never {
  if (err instanceof ApiError) throw err;
  if (err instanceof ApiV1Error) throw new ApiError(err.status, err.message, err.detail);
  throw err;
}

/** Página da listagem de anexos ao montar a árvore (a API aceita até 2000). */
const ATTACHMENT_PAGE = 1000;

export function createPathApi(v1: ApiV1, base = "/api/v1") {
  const libs = new Map<string, Library>(); // slug -> biblioteca
  const folderIds = new Map<string, string>(); // caminho -> id da pasta
  const noteIds = new Map<string, string>(); // caminho -> id da nota
  const notePaths = new Map<string, string>(); // id da nota -> caminho
  const attachmentIds = new Map<string, string>(); // biblioteca/pasta/nome (caminho exato) -> id
  const attachmentsByName = new Map<string, string | null>(); // biblioteca/nome -> id; null = nome repetido em pastas

  function rememberAttachment(exactPath: string, lib: string, name: string, id: string): void {
    attachmentIds.set(exactPath, id);
    const key = `${lib}/${name}`;
    const known = attachmentsByName.get(key);
    attachmentsByName.set(key, known === undefined || known === id ? id : null);
  }

  async function loadLibraries(): Promise<Library[]> {
    const list = await v1.libraries.list();
    libs.clear();
    for (const l of list) libs.set(l.slug, l);
    return list;
  }

  function indexTree(lib: Library, tree: LibraryTree, out: LibraryEntry[]): void {
    // A árvore mostra o nome (renomeável); o caminho segue pelo slug, que não muda.
    out.push({ path: lib.slug, name: lib.name || lib.slug, type: "library" });
    const walk = (folders: TreeFolder[]) => {
      for (const f of folders) {
        const path = `${lib.slug}/${f.path}`;
        folderIds.set(path, f.id);
        out.push({ path, name: f.name, type: "directory" });
        for (const n of f.notes) addNote(lib, `${path}/${n.slug}.md`, n, out);
        walk(f.folders);
      }
    };
    walk(tree.folders);
    for (const n of tree.notes) addNote(lib, `${lib.slug}/${n.slug}.md`, n, out);
  }

  function addNote(_lib: Library, path: string, n: { id: string; slug: string }, out: LibraryEntry[]): void {
    noteIds.set(path, n.id);
    notePaths.set(n.id, path);
    out.push({ path, name: `${n.slug}.md`, type: "file", kind: "markdown" });
  }

  async function tree(): Promise<LibraryEntry[]> {
    try {
      const list = await loadLibraries();
      folderIds.clear();
      noteIds.clear();
      notePaths.clear();
      attachmentIds.clear();
      attachmentsByName.clear();
      const out: LibraryEntry[] = [];
      for (const lib of list) {
        const t = await v1.libraries.tree(lib.id);
        indexTree(lib, t, out);
        const folderPaths = new Map([...folderIds].map(([path, id]) => [id, path]));
        try {
          // Pagina: com mais de uma página de anexos, os antigos também precisam resolver na prévia.
          for (let offset = 0; ; offset += ATTACHMENT_PAGE) {
            const page = await v1.attachments.list({ library_id: lib.id, limit: ATTACHMENT_PAGE, offset });
            for (const a of page) {
              const dir = (a.folder_id && folderPaths.get(a.folder_id)) || lib.slug;
              rememberAttachment(`${dir}/${a.name}`, lib.slug, a.name, a.id);
            }
            if (page.length < ATTACHMENT_PAGE) break;
          }
        } catch {
          /* anexos são opcionais para a árvore */
        }
      }
      return out;
    } catch (err) {
      return wrap(err);
    }
  }

  async function noteId(path: string): Promise<string> {
    if (!noteIds.has(path)) await tree();
    const id = noteIds.get(path);
    if (!id) throw notFound(path);
    return id;
  }

  async function libraryOfPath(path: string): Promise<Library> {
    const slug = path.split("/")[0];
    if (!libs.has(slug)) await loadLibraries();
    const lib = libs.get(slug);
    if (!lib) throw notFound(`Biblioteca ${slug}`);
    return lib;
  }

  /** Id da pasta (`null` = raiz da biblioteca). */
  async function folderId(path: string): Promise<string | null> {
    if (!path.includes("/")) return null;
    if (!folderIds.has(path)) await tree();
    const id = folderIds.get(path);
    if (!id) throw notFound(`Pasta ${path}`);
    return id;
  }

  /** ETag opaco `<id>:<revisão>`: a gravação vai para a nota do etag, mesmo que o caminho passe a apontar para outra. */
  const etagOf = (n: Pick<Note, "id" | "current_revision">) => `${n.id}:${n.current_revision}`;
  const asText = (n: Note) => serializeNote(n.frontmatter, n.body);

  async function run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      return wrap(err);
    }
  }

  return {
    async libraries(): Promise<string[]> {
      return run(async () => (await loadLibraries()).map((l) => l.slug));
    },

    async createLibrary(name: string): Promise<string> {
      return run(async () => (await v1.libraries.create({ slug: slugify(name), name: name.trim() })).slug);
    },

    tree,

    /** Id da nota do caminho (mapa da árvore); `null` se não existe. */
    async noteIdOf(path: string): Promise<string | null> {
      try {
        return await noteId(path);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        return wrap(err); // erro de rede/servidor: quem chama pode tentar de novo
      }
    },

    async readFile(path: string): Promise<{ content: string; etag: string }> {
      return run(async () => {
        const note = await v1.notes.get(await noteId(path));
        return { content: asText(note), etag: etagOf(note) };
      });
    },

    async createFile(path: string, content: string): Promise<{ path: string; etag: string }> {
      if (!path.toLowerCase().endsWith(".md")) throw new ApiError(400, "Só notas Markdown ficam no banco do Biblo.");
      return run(async () => {
        const lib = await libraryOfPath(path);
        const parsed = parseNoteText(content);
        const slug = stripExtension(baseName(path));
        const note = await v1.notes.create({
          library_id: lib.id,
          folder_id: await folderId(parentOf(path)),
          slug,
          title: parsed.title ?? slug,
          frontmatter: parsed.frontmatter,
          body: parsed.body,
          save: { type: "manual" },
        });
        noteIds.set(path, note.id);
        notePaths.set(note.id, path);
        return { path, etag: etagOf(note) };
      });
    },

    async saveFile(path: string, content: string, etag: string): Promise<string> {
      try {
        const sep = etag.lastIndexOf(":");
        const id = etag.slice(0, sep);
        const revision = Number(etag.slice(sep + 1));
        if (sep < 0 || !id || Number.isNaN(revision)) throw new ApiError(400, "ETag inválido: reabra a nota.");
        const parsed = parseNoteText(content);
        const patch: { body: string; frontmatter?: Frontmatter } = { body: parsed.body };
        // O frontmatter só vai se o bloco mudou em relação ao banco (evita regravar metadados sem querer).
        const current = await v1.notes.get(id);
        if (JSON.stringify(sortKeys(parsed.frontmatter)) !== JSON.stringify(sortKeys(current.frontmatter))) patch.frontmatter = parsed.frontmatter;
        const note = await v1.notes.update(id, patch, revision, { type: "autosave" });
        notePaths.set(note.id, notePaths.get(note.id) ?? path);
        return etagOf(note);
      } catch (err) {
        if (err instanceof ConflictErrorV1 && err.current) {
          throw new ConflictError(serializeNote(err.current.frontmatter, err.current.body), `${err.current.note_id}:${err.current.number}`);
        }
        return wrap(err);
      }
    },

    /** Excluir = arquivar (K4). */
    async deleteFile(path: string): Promise<void> {
      await run(async () => {
        const id = await noteId(path);
        const note = await v1.notes.get(id);
        await v1.notes.archive(id, note.current_revision);
      });
    },

    async move(source: string, destination: string): Promise<string> {
      return run(async () => {
        if (!source.includes("/")) throw new ApiError(400, "Renomear ou mover a biblioteca não é suportado.");
        const fromLib = source.split("/")[0];
        const toLib = destination.split("/")[0];
        if (source.toLowerCase().endsWith(".md")) {
          const id = await noteId(source);
          let note = await v1.notes.get(id);
          const newSlug = stripExtension(baseName(destination));
          if (newSlug !== note.slug) note = (await v1.notes.rename(id, { slug: newSlug }, note.current_revision)).note;
          if (toLib !== fromLib) {
            const target = await libraryOfPath(toLib);
            note = await v1.notes.move(
              id,
              { folder_id: await folderId(parentOf(destination)), library_id: target.id },
              note.current_revision,
            );
          } else if (parentOf(destination) !== parentOf(source)) {
            note = await v1.notes.move(id, { folder_id: await folderId(parentOf(destination)) }, note.current_revision);
          }
          await tree();
          return destination;
        }
        if (toLib !== fromLib) throw new ApiError(400, "Mover pasta entre bibliotecas não é suportado: mova as notas.");
        const id = await folderId(source);
        if (!id) throw notFound(source);
        const patch: { name?: string; parent_id?: string | null } = {};
        if (baseName(destination) !== baseName(source)) patch.name = baseName(destination);
        if (parentOf(destination) !== parentOf(source)) patch.parent_id = await folderId(parentOf(destination));
        if (Object.keys(patch).length) await v1.folders.update(id, patch);
        await tree();
        return destination;
      });
    },

    /**
     * Impacto de mover a nota `source` para `destination` quando muda de biblioteca; `null` se fica na mesma (ou não é
     * nota). Não grava nada.
     */
    async previewMove(source: string, destination: string): Promise<MoveImpact | null> {
      return run(async () => {
        const toLib = destination.split("/")[0];
        if (!source.toLowerCase().endsWith(".md") || toLib === source.split("/")[0]) return null;
        const id = await noteId(source);
        const note = await v1.notes.get(id);
        const target = await libraryOfPath(toLib);
        const res = await v1.notes.movePreview(
          id,
          { folder_id: await folderId(parentOf(destination)), library_id: target.id },
          note.current_revision,
        );
        return res.impact;
      });
    },

    /** Renomeia a biblioteca (só o nome exibido; o slug e os caminhos ficam). */
    async renameLibrary(slug: string, name: string): Promise<void> {
      await run(async () => {
        const lib = await libraryOfPath(slug);
        await v1.libraries.update(lib.id, { name });
        await tree();
      });
    },

    async createFolder(path: string): Promise<void> {
      await run(async () => {
        const lib = await libraryOfPath(path);
        const parent = parentOf(path);
        await v1.folders.create({ library_id: lib.id, parent_id: await folderId(parent), name: baseName(path) });
      });
    },

    /**
     * Apaga a pasta. Com `recursive`, a árvore de pastas vazias sai numa transação só no servidor: se houver nota
     * (mesmo arquivada), anexo ou entrega em qualquer subpasta, vem 409 e nada muda (D4).
     */
    async deleteFolder(path: string, recursive: boolean): Promise<void> {
      await run(async () => {
        await tree();
        const id = await folderId(path);
        if (!id) throw notFound(path);
        await v1.folders.delete(id, { recursive });
      });
    },

    /** Envia a imagem como anexo da biblioteca de `folder` ("biblioteca/assets") e devolve `folder/nome`. */
    async uploadAsset(file: File, folder: string): Promise<string> {
      return run(async () => {
        const lib = await libraryOfPath(folder);
        const att = await v1.attachments.upload(file, { library_id: lib.id, name: file.name });
        const path = joinPath(folder, att.name);
        rememberAttachment(path, lib.slug, att.name, att.id);
        return path;
      });
    },

    /**
     * URL do conteúdo do anexo (o cache vem da árvore e dos uploads). Primeiro o caminho exato (pasta + nome); sem ele,
     * o nome, só se for único na biblioteca: nome repetido em pastas diferentes nunca escolhe um dos anexos ao acaso.
     */
    assetUrl(path: string): string {
      const lib = path.split("/")[0];
      const id = attachmentIds.get(path) ?? attachmentsByName.get(`${lib}/${baseName(path)}`);
      return id ? `${base}/attachments/${encodeURIComponent(id)}/content` : `${base}/attachments/desconhecido/content`;
    },

    async resolveLink(target: string, library: string): Promise<string | null> {
      return run(async () => {
        const lib = await libraryOfPath(library);
        const r = await v1.links.resolve(lib.id, target);
        if (!r.note_id) return null;
        if (!notePaths.has(r.note_id)) await tree();
        return notePaths.get(r.note_id) ?? null;
      });
    },

    async links(path: string): Promise<LinksInfo> {
      return run(async () => {
        const id = await noteId(path);
        const [out, back] = await Promise.all([v1.links.outgoing(id), v1.links.backlinks(id)]);
        if (back.backlinks.some((b) => !notePaths.has(b.note.id)) || out.outgoing.some((o) => o.target_note_id && !notePaths.has(o.target_note_id))) await tree();
        return {
          backlinks: back.backlinks.map((b) => ({ path: notePaths.get(b.note.id) ?? b.note.slug, title: b.note.title, kind: "markdown" as const })),
          outgoing: out.outgoing.map((o) => ({ target: o.target_key, path: o.target_note_id ? (notePaths.get(o.target_note_id) ?? null) : null })),
        };
      });
    },

    async graphLocal(path: string, depth = 1): Promise<LocalGraphData> {
      return run(async () => {
        const id = await noteId(path);
        const g = await v1.graph.local(id, depth === 2 ? 2 : 1);
        if (g.nodes.some((n) => n.note_id && !notePaths.has(n.note_id))) await tree();
        const pathOf = (n: { note_id: string | null }) => (n.note_id ? (notePaths.get(n.note_id) ?? null) : null);
        return {
          center: path,
          depth,
          nodes: g.nodes.map((n) => ({
            id: n.id,
            path: pathOf(n),
            title: n.title,
            kind: n.unresolved ? null : ("markdown" as const),
            isCenter: n.is_center,
            unresolved: n.unresolved,
          })),
          edges: g.edges.map((e) => ({ source: e.source, target: e.target, kind: "outgoing" as const })),
        };
      });
    },
  };
}

export type PathApi = ReturnType<typeof createPathApi>;
