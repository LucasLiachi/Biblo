import { beforeEach, describe, expect, it } from "vitest";

import { ApiError, ConflictError } from "./client";
import { createPathApi } from "./pathApi";
import { createApiV1, createMockApi, FIXTURE_IDS, type MockApi } from "./v1";

let mock: MockApi;
let v1: ReturnType<typeof createApiV1>;
let api: ReturnType<typeof createPathApi>;

beforeEach(() => {
  mock = createMockApi();
  v1 = createApiV1({ fetch: mock.fetch });
  api = createPathApi(v1);
});

const calls = () => mock.calls.map((c) => `${c.method} ${c.path}`);

describe("camada caminho -> id sobre a v1", () => {
  it("árvore: bibliotecas, pastas e notas viram entradas por caminho, só pela v1", async () => {
    const tree = await api.tree();
    const paths = tree.map((e) => e.path);
    expect(tree.filter((e) => e.type === "library").map((e) => e.path)).toEqual(["second-brain", "rascunhos"]);
    expect(paths).toContain("second-brain/knowledge");
    expect(tree.some((e) => e.type === "file" && e.path.startsWith("second-brain/knowledge/TEC") && e.path.endsWith(".md"))).toBe(true);
    expect(calls().length).toBeGreaterThan(0);
    expect(calls().some((c) => c.includes("/files") || c.includes("/assets?"))).toBe(false);
  });

  it("abrir: devolve frontmatter + corpo e a revisão como etag", async () => {
    const tree = await api.tree();
    const file = tree.find((e) => e.type === "file")!;
    const { content, etag } = await api.readFile(file.path);
    const note = mock.db.notes.find((n) => `${n.slug}.md` === file.name)!;
    expect(content).toContain(note.body.slice(0, 20));
    expect(etag).toBe(`${note.id}:${note.current_revision}`);
  });

  it("criar + salvar: If-Match com a revisão; 409 vira ConflictError com o conteúdo deles", async () => {
    await api.tree();
    const created = await api.createFile("rascunhos/ideias-novas.md", "# Novas\n\ncorpo");
    expect(created.path).toBe("rascunhos/ideias-novas.md");
    const etag2 = await api.saveFile(created.path, "# Novas\n\ncorpo 2", created.etag);
    expect(Number(etag2.split(":")[1])).toBeGreaterThan(Number(created.etag.split(":")[1]));
    const err = await api.saveFile(created.path, "# Novas\n\nminha", created.etag).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.theirs).toContain("corpo 2");
    expect(err.theirsEtag).toBe(etag2);
  });

  it("pasta e mover/renomear arquivo", async () => {
    await api.tree();
    await api.createFolder("rascunhos/sub");
    const f = await api.createFile("rascunhos/a.md", "# A\n");
    const moved = await api.move(f.path, "rascunhos/sub/a.md");
    expect(moved).toBe("rascunhos/sub/a.md");
    const renamed = await api.move(moved, "rascunhos/sub/b.md");
    expect(renamed).toBe("rascunhos/sub/b.md");
    expect((await api.readFile(renamed)).content).toContain("# A");
    const tree = await api.tree();
    expect(tree.map((e) => e.path)).toContain("rascunhos/sub/b.md");
    await api.deleteFile(renamed);
    expect((await api.tree()).map((e) => e.path)).not.toContain("rascunhos/sub/b.md");
    await api.createFolder("rascunhos/vazia");
    await api.deleteFolder("rascunhos/vazia", true);
    expect((await api.tree()).map((e) => e.path)).not.toContain("rascunhos/vazia");
  });

  it("árvore mostra o nome da biblioteca; renomear muda só o nome (slug e caminhos ficam)", async () => {
    const tree = await api.tree();
    expect(tree.find((e) => e.type === "library" && e.path === "rascunhos")!.name).toBe("Rascunhos");
    await api.renameLibrary("rascunhos", "Leituras 2026");
    const after = await api.tree();
    const lib = after.find((e) => e.type === "library" && e.path === "rascunhos")!;
    expect(lib.name).toBe("Leituras 2026");
    expect(calls()).toContain(`PATCH /libraries/${FIXTURE_IDS.rascunhos}`);
  });

  it("mover nota para outra biblioteca: prévia sem gravar e move com library_id, mesmo id (item 8)", async () => {
    await api.tree();
    const f = await api.createFile("rascunhos/vai.md", "# Vai\n");
    const id = mock.db.notes.find((n) => n.slug === "vai")!.id;
    const revs = mock.db.notes.find((n) => n.id === id)!.current_revision;
    const impact = await api.previewMove(f.path, "second-brain/vai.md");
    expect(impact).not.toBeNull();
    expect(mock.db.notes.find((n) => n.id === id)!.library_id).toBe(FIXTURE_IDS.rascunhos);
    expect(mock.db.notes.find((n) => n.id === id)!.current_revision).toBe(revs);
    expect(await api.previewMove(f.path, "rascunhos/sub-nao-importa/vai.md")).toBeNull(); // mesma biblioteca
    mock.db.libraries.find((l) => l.id === FIXTURE_IDS.secondBrain)!.validate_contract = false;
    expect(await api.move(f.path, "second-brain/vai.md")).toBe("second-brain/vai.md");
    const moved = mock.db.notes.find((n) => n.id === id)!;
    expect(moved.library_id).toBe(FIXTURE_IDS.secondBrain);
    expect((await api.tree()).map((e) => e.path)).toContain("second-brain/vai.md");
  });

  it("mover pasta entre bibliotecas é recusado sem mexer em nada", async () => {
    await api.tree();
    await api.createFolder("rascunhos/caixa");
    const err = await api.move("rascunhos/caixa", "second-brain/caixa").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toMatch(/entre bibliotecas/);
    expect(mock.db.folders.some((x) => x.name === "caixa" && x.library_id === FIXTURE_IDS.rascunhos)).toBe(true);
  });

  it("biblioteca nova pela v1", async () => {
    expect(await api.createLibrary("nova")).toBe("nova");
    expect((await api.libraries()).includes("nova")).toBe(true);
  });

  it("anexo: upload pela v1 e URL do conteúdo", async () => {
    await api.tree();
    const path = await api.uploadAsset(new File(["x"], "foto.png", { type: "image/png" }), "rascunhos/assets");
    expect(path).toBe("rascunhos/assets/foto.png");
    expect(api.assetUrl(path)).toMatch(/^\/api\/v1\/attachments\/.+\/content$/);
  });

  it("anexo: mesmo nome em pastas diferentes não colide (D3)", async () => {
    const lib = mock.db.libraries.find((l) => l.slug === "second-brain")!;
    const [f1, f2] = mock.db.folders.filter((f) => f.library_id === lib.id);
    const base = { library_id: lib.id, name: "grafico.png", mime: "image/png", size: 1, sha256: "x", origin: "importacao", created_at: "2026-11-25T00:00:00Z", used_by: [] };
    mock.db.attachments.push({ ...base, id: "att-um", folder_id: f1.id }, { ...base, id: "att-dois", folder_id: f2.id });
    await api.tree();
    expect(api.assetUrl(`second-brain/${f1.path}/grafico.png`)).toBe("/api/v1/attachments/att-um/content");
    expect(api.assetUrl(`second-brain/${f2.path}/grafico.png`)).toBe("/api/v1/attachments/att-dois/content");
    // Só o nome, repetido: nenhum dos dois é escolhido ao acaso.
    expect(api.assetUrl("second-brain/grafico.png")).toBe("/api/v1/attachments/desconhecido/content");
    // Nome único continua achado só pelo nome, como antes.
    expect(api.assetUrl("second-brain/assets/diagrama-transformers.png")).toBe(`/api/v1/attachments/${FIXTURE_IDS.attachmentPng}/content`);
  });

  it("links e grafo local no formato por caminho", async () => {
    const tree = await api.tree();
    const rag = mock.db.notes.find((n) => n.id === FIXTURE_IDS.rag)!;
    const path = tree.find((e) => e.name === `${rag.slug}.md`)!.path;
    const info = await api.links(path);
    expect(Array.isArray(info.outgoing)).toBe(true);
    const g = await api.graphLocal(path, 1);
    expect(g.nodes.some((n) => n.isCenter && n.path === path)).toBe(true);
  });

  it("caminho desconhecido: 404 como ApiError", async () => {
    await api.tree();
    const err = await api.readFile("second-brain/nao-existe.md").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(404);
  });
});

describe("camada caminho -> id: correções da rodada 2", () => {
  it("saveFile só envia frontmatter se o bloco mudou (e preserva tipos)", async () => {
    const tree = await api.tree();
    const rag = mock.db.notes.find((n) => n.id === FIXTURE_IDS.rag)!;
    const path = tree.find((e) => e.name === `${rag.slug}.md`)!.path;
    const { content, etag } = await api.readFile(path);
    const before = JSON.stringify(rag.frontmatter);
    mock.calls.length = 0;
    await api.saveFile(path, content.replace(/\n---\n[\s\S]*$/, (m) => m) + "\nmais", etag);
    const patch = mock.calls.find((c) => c.method === "PATCH")!;
    expect(patch.body.frontmatter).toBeUndefined();
    expect(JSON.stringify(mock.db.notes.find((n) => n.id === rag.id)!.frontmatter)).toBe(before);
  });

  it("etag é <id>:<rev> e grava na nota do etag, não na do caminho atual", async () => {
    await api.tree();
    const a = await api.createFile("rascunhos/a1.md", "# A1\n");
    expect(a.etag).toMatch(/^.+:\d+$/);
    const b = await api.createFile("rascunhos/b1.md", "# B1\n");
    // o caminho a1 passa a apontar para a nota b1
    await api.move("rascunhos/a1.md", "rascunhos/a2.md");
    const etagA = (await api.readFile("rascunhos/a2.md")).etag;
    await api.move("rascunhos/b1.md", "rascunhos/a1.md");
    await api.saveFile("rascunhos/a1.md", "# editado\n", etagA);
    const noteA = mock.db.notes.find((n) => n.slug === "a2")!;
    const noteB = mock.db.notes.find((n) => n.slug === "a1")!;
    expect(noteA.body).toContain("editado");
    expect(noteB.body).not.toContain("editado");
    expect(b.etag).toBeTruthy();
  });

  it("excluir pasta com nota (mesmo arquivada): recusa sem mexer em nada", async () => {
    await api.tree();
    await api.createFolder("rascunhos/cheia");
    const f = await api.createFile("rascunhos/cheia/n.md", "# N\n");
    const err = await api.deleteFolder("rascunhos/cheia", true).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toMatch(/nota/i);
    expect(mock.db.notes.find((n) => n.slug === "n")!.status).toBe("ativa");
    await api.deleteFile(f.path);
    const err2 = await api.deleteFolder("rascunhos/cheia", true).catch((e) => e);
    expect(err2).toBeInstanceOf(ApiError);
    expect(mock.db.folders.some((x) => x.name === "cheia")).toBe(true);
  });

  it("excluir árvore com anexo numa subpasta: 409 e nenhuma subpasta some antes (D4)", async () => {
    await api.tree();
    await api.createFolder("rascunhos/p");
    await api.createFolder("rascunhos/p/vazia");
    await api.createFolder("rascunhos/p/funda");
    const funda = mock.db.folders.find((x) => x.path === "p/funda")!;
    mock.db.attachments.push({
      id: "att-funda", library_id: funda.library_id, folder_id: funda.id, name: "x.png", mime: "image/png", size: 1,
      sha256: "x", origin: "upload", created_at: "2026-11-25T00:00:00Z", used_by: [],
    });
    const before = mock.db.folders.length;
    const err = await api.deleteFolder("rascunhos/p", true).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/1 anexo/);
    expect(mock.db.folders.length).toBe(before);
    expect(calls().filter((c) => c.startsWith("DELETE /folders"))).toHaveLength(1);
  });

  it("excluir árvore de pastas vazias funciona", async () => {
    await api.tree();
    await api.createFolder("rascunhos/p");
    await api.createFolder("rascunhos/p/q");
    await api.deleteFolder("rascunhos/p", true);
    expect((await api.tree()).map((e) => e.path)).not.toContain("rascunhos/p");
  });

  it("createLibrary normaliza o nome para slug", async () => {
    expect(await api.createLibrary("Minha Biblioteca Ação")).toBe("minha-biblioteca-acao");
    expect(mock.db.libraries.find((l) => l.slug === "minha-biblioteca-acao")!.name).toBe("Minha Biblioteca Ação");
  });

  it("noteIdOf: acha pelo mapa da árvore (sem busca por slug)", async () => {
    const tree = await api.tree();
    const rag = mock.db.notes.find((n) => n.id === FIXTURE_IDS.rag)!;
    const path = tree.find((e) => e.name === `${rag.slug}.md`)!.path;
    expect(await api.noteIdOf(path)).toBe(rag.id);
    expect(await api.noteIdOf("rascunhos/nao-existe.md")).toBeNull();
  });
});

describe("camada caminho -> id: rodada 3", () => {
  it("excluir pasta checa notas arquivadas por notes.list mesmo se a árvore não as mostrar", async () => {
    const realTree = v1.libraries.tree;
    v1.libraries.tree = async (id: string, o?: { signal?: AbortSignal }) => {
      const t = await realTree(id, o);
      const strip = (fs: typeof t.folders): typeof t.folders => fs.map((f) => ({ ...f, notes: f.notes.filter((n) => n.status !== "arquivada"), folders: strip(f.folders) }));
      return { ...t, folders: strip(t.folders), notes: t.notes.filter((n) => n.status !== "arquivada") };
    };
    await api.tree();
    await api.createFolder("rascunhos/arq");
    await api.createFolder("rascunhos/arq/sub");
    const f = await api.createFile("rascunhos/arq/sub/n.md", "# N\n");
    await api.deleteFile(f.path);
    const err = await api.deleteFolder("rascunhos/arq", true).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toMatch(/nota/i);
    expect(mock.db.folders.some((x) => x.name === "sub")).toBe(true);
    expect(mock.db.folders.some((x) => x.name === "arq")).toBe(true);
  });

  it("noteIdOf: erro de rede sobe (não vira null) e a nova tentativa funciona", async () => {
    const tree = await api.tree();
    const rag = mock.db.notes.find((n) => n.id === FIXTURE_IDS.rag)!;
    const path = tree.find((e) => e.name === `${rag.slug}.md`)!.path;
    const api2 = createPathApi(v1);
    mock.failNext({ method: "GET", path: /libraries/, status: 500 });
    await expect(api2.noteIdOf(path)).rejects.toBeDefined();
    expect(await api2.noteIdOf(path)).toBe(rag.id);
  });
});
