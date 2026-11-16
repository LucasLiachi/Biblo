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
    expect(etag).toBe(String(note.current_revision));
  });

  it("criar + salvar: If-Match com a revisão; 409 vira ConflictError com o conteúdo deles", async () => {
    await api.tree();
    const created = await api.createFile("rascunhos/ideias-novas.md", "# Novas\n\ncorpo");
    expect(created.path).toBe("rascunhos/ideias-novas.md");
    const etag2 = await api.saveFile(created.path, "# Novas\n\ncorpo 2", created.etag);
    expect(Number(etag2)).toBeGreaterThan(Number(created.etag));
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
