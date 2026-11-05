import { beforeEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createSessionClient, TooManyRequestsError, type ApiV1 } from "./client";
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from "./errors";
import { FIXTURE_IDS } from "./fixtures";
import { createMockApi, type MockApi } from "./mock";
import { lastNonAutosave, undoTarget } from "./helpers";

const ID = FIXTURE_IDS;
let mock: MockApi;
let api: ApiV1;

beforeEach(() => {
  mock = createMockApi();
  api = createApiV1({ fetch: mock.fetch });
});

describe("mock server: leitura", () => {
  it("lista bibliotecas, árvore e taxonomia", async () => {
    expect((await api.libraries.list()).map((l) => l.slug)).toEqual(["second-brain", "rascunhos"]);
    const tree = await api.libraries.tree(ID.secondBrain);
    expect(tree.folders.map((f) => f.name)).toEqual(["knowledge", "recursos"]);
    const tec = tree.folders[0].folders.find((f) => f.name === "TEC_Tecnologia")!;
    expect(tec.folders.map((f) => f.name)).toContain("IA_Inteligencia-Artificial");
    expect((await api.taxonomy.get()).areas).toHaveLength(11);
  });

  it("lista notas com filtros e paginação", async () => {
    const all = await api.notes.list({ library_id: ID.secondBrain });
    expect(all.total).toBeGreaterThanOrEqual(12);
    const ia = await api.notes.list({ area: "TEC", subarea: "IA" });
    expect(ia.items.every((n) => n.area === "TEC" && n.subarea === "IA")).toBe(true);
    const q = await api.notes.list({ q: "transformers" });
    expect(q.items.map((n) => n.id)).toContain(ID.transformers);
    const page = await api.notes.list({ library_id: ID.secondBrain, limit: 2, offset: 1 });
    expect(page.items).toHaveLength(2);
    expect(page.items[0].id).toBe(all.items[1].id);
  });

  it("404 para nota inexistente", async () => {
    await expect(api.notes.get("nao-existe")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("links, backlinks, menções e link quebrado", async () => {
    const out = await api.links.outgoing(ID.transformers);
    const broken = out.outgoing.find((l) => l.target_key === ID.brokenTarget)!;
    expect(broken.target_note_id).toBeNull();
    const att = out.outgoing.find((l) => l.target_note_id === ID.attention)!;
    expect(att).toBeDefined();
    const back = await api.links.backlinks(ID.attention);
    expect(back.backlinks.map((b) => b.note.id)).toContain(ID.transformers);
    const mentions = await api.links.backlinks(ID.embeddings);
    expect(mentions.mentions.map((m) => m.note.id)).toContain(ID.rag);
    expect(await api.links.resolve(ID.secondBrain, "Mecanismo de atenção")).toEqual({
      target: "Mecanismo de atenção",
      note_id: ID.attention,
    });
  });

  it("grafo local e global com filtro", async () => {
    const local = await api.graph.local(ID.transformers, 1);
    expect(local.center).toBe(`note:${ID.transformers}`);
    expect(local.nodes.find((n) => n.is_center)?.note_id).toBe(ID.transformers);
    expect(local.nodes.some((n) => n.unresolved)).toBe(true);
    const global = await api.graph.global({ area: "ADM" });
    expect(global.nodes.length).toBeGreaterThan(0);
    expect(global.nodes.filter((n) => !n.unresolved).every((n) => n.area === "ADM")).toBe(true);
  });

  it("tags com contagem e busca com destaque", async () => {
    const tags = await api.tags.list({ library_id: ID.secondBrain });
    expect(tags.find((t) => t.name === "ia")?.count).toBeGreaterThanOrEqual(2);
    const res = await api.search.query({ q: "atenção" });
    expect(res.mode).toBe("text");
    const hit = res.results[0];
    const [s, e] = hit.highlights[0];
    expect(hit.snippet.slice(s, e).toLowerCase()).toBe("atenção");
  });

  it("entregas do Vegapunk e o alvo do Desfazer", async () => {
    const list = await api.deliveries.list();
    expect(list.map((d) => d.type)).toEqual(["revisar", "criar"]); // mais recente primeiro
    const revisar = list[0];
    expect(undoTarget(revisar)).toEqual({ action: "restaurar", note_id: ID.pgvector, revision_id: revisar.previous_revision_id });
    // desfazer `criar` = arquivar a nota, com confirmação (não um null silencioso)
    expect(undoTarget(list[1])).toEqual({ action: "arquivar", note_id: ID.hostile, requires_confirmation: true });
  });

  it("anexos com uso e conteúdo", async () => {
    const atts = await api.attachments.list({ library_id: ID.secondBrain });
    const png = atts.find((a) => a.mime === "image/png")!;
    expect(png.used_by.map((n) => n.id)).toContain(ID.transformers);
    const res = await mock.fetch(api.attachments.url(png.id));
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("mock server: escrita, revisões e conflito", () => {
  it("cada opção de salvamento gera o tipo de revisão certo", async () => {
    let note = await api.notes.get(ID.embeddings);
    note = await api.notes.update(note.id, { body: note.body + "\na" }, note.current_revision, { type: "autosave" });
    note = await api.notes.update(note.id, { body: note.body + "\nb" }, note.current_revision, { type: "manual" });
    note = await api.notes.update(note.id, { body: note.body + "\nc" }, note.current_revision, {
      type: "nomeada",
      label: "pronta",
    });
    const revs = await api.revisions.list(note.id);
    expect(revs.slice(-3).map((r) => [r.type, r.author, r.label])).toEqual([
      ["autosave", "humano", null],
      ["manual", "humano", null],
      ["nomeada", "humano", "pronta"],
    ]);
    expect(mock.calls.filter((c) => c.method === "PATCH").map((c) => c.body.save.type)).toEqual([
      "autosave",
      "manual",
      "nomeada",
    ]);
  });

  it("duas escritas com o mesmo If-Match: a segunda recebe ConflictError com a revisão atual", async () => {
    const note = await api.notes.get(ID.embeddings);
    const first = await api.notes.update(note.id, { body: "primeira" }, note.current_revision, { type: "manual" });
    const err = await api.notes
      .update(note.id, { body: "segunda" }, note.current_revision, { type: "manual" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.current.number).toBe(first.current_revision);
    expect(err.current.body).toBe("primeira");
  });

  it("422 do CONTRATO na second-brain, livre na rascunhos", async () => {
    const err = await api.notes
      .create({
        library_id: ID.secondBrain,
        folder_id: ID.folderTecIa,
        slug: "Fora Do Padrao",
        title: "X",
        area: "XYZ",
        subarea: "IA",
        frontmatter: { tipo: "literatura" },
        body: "x",
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.fields.map((f: { field: string }) => f.field).sort()).toEqual([
      "area",
      "frontmatter.fontes",
      "frontmatter.id_criacao",
      "frontmatter.tags",
      "slug",
    ]);
    expect(err.messageFor("area")).toMatch(/não existe na taxonomia/);

    const ok = await api.notes.create({
      library_id: ID.rascunhos,
      folder_id: null,
      slug: "qualquer coisa",
      title: "Livre",
      frontmatter: {},
      body: "[[Mecanismo de atenção]]",
    });
    expect(ok.current_revision).toBe(1);
  });

  it("subárea precisa pertencer à área", async () => {
    const err = await api.notes
      .create({
        library_id: ID.secondBrain,
        folder_id: ID.folderTecIa,
        slug: "2026-11-04_TEC_FIN_CORE_x_v01",
        title: "X",
        area: "TEC",
        subarea: "FIN",
        frontmatter: { id_criacao: 202611040000, tipo: "literatura", fontes: [], tags: [] },
        body: "x",
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.messageFor("subarea")).toMatch(/FIN/);
  });

  it("restaurar cria revisão restauracao sem reescrever o histórico; diff entre revisões", async () => {
    const before = await api.revisions.list(ID.transformers);
    const target = before[0];
    const note = await api.notes.get(ID.transformers);
    const restored = await api.revisions.restore(note.id, target.id, note.current_revision);
    const after = await api.revisions.list(ID.transformers);
    expect(after).toHaveLength(before.length + 1);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.at(-1)!.type).toBe("restauracao");
    expect(restored.body).toBe((await api.revisions.get(target.id)).body);

    const diff = await api.revisions.diff(ID.transformers, 1, note.current_revision);
    expect(diff.lines.some((l) => l.op === "add")).toBe(true);
    expect(diff.lines.filter((l) => l.op !== "add").map((l) => l.text)).toEqual(
      (await api.revisions.get(target.id)).body.split("\n"),
    );
  });

  it("descartar alterações aponta para a última revisão não-autosave", async () => {
    const revs = await api.revisions.list(ID.transformers);
    const target = lastNonAutosave(revs)!;
    expect(target.type).not.toBe("autosave");
    expect(revs.at(-1)!.type).toBe("autosave");
  });

  it("renomear: dry_run conta os links; confirmar atualiza os wikilinks", async () => {
    const note = await api.notes.get(ID.attention);
    const preview = await api.notes.rename(note.id, { slug: "2026-06-01_TEC_IA_CORE_atencao_v02", dry_run: true }, note.current_revision);
    expect(preview.dry_run).toBe(true);
    expect(preview.updated_links).toBeGreaterThanOrEqual(1);
    expect((await api.notes.get(note.id)).slug).toBe(note.slug);

    const done = await api.notes.rename(note.id, { slug: "2026-06-01_TEC_IA_CORE_atencao_v02" }, note.current_revision);
    expect(done.updated_links).toBe(preview.updated_links);
    const t = await api.notes.get(ID.transformers);
    expect(t.body).toContain("[[2026-06-01_TEC_IA_CORE_atencao_v02");
    expect((await api.links.backlinks(note.id)).backlinks.map((b) => b.note.id)).toContain(ID.transformers);
  });

  it("renomear não lista nem reescreve notas arquivadas (KB § 12)", async () => {
    const linker = await api.notes.get(ID.transformers);
    const note = await api.notes.get(ID.attention);
    expect(linker.body).toContain(`[[${note.slug}`);
    const archived = await api.notes.archive(linker.id, linker.current_revision);
    const revsBefore = await api.revisions.list(linker.id);

    const newSlug = "2026-06-01_TEC_IA_CORE_atencao_v02";
    const preview = await api.notes.rename(note.id, { slug: newSlug, dry_run: true }, note.current_revision);
    expect(preview.affected_notes.map((r) => r.id)).not.toContain(linker.id);

    const done = await api.notes.rename(note.id, { slug: newSlug }, note.current_revision);
    expect(done.affected_notes.map((r) => r.id)).not.toContain(linker.id);
    expect(done.updated_links).toBe(preview.updated_links);
    const after = await api.notes.get(linker.id);
    expect(after.body).toBe(archived.body);
    expect(after.current_revision).toBe(archived.current_revision);
    expect(await api.revisions.list(linker.id)).toEqual(revsBefore);
  });

  it("mover e arquivar", async () => {
    let note = await api.notes.get(ID.embeddings);
    note = await api.notes.move(note.id, { folder_id: ID.folderTecDev }, note.current_revision);
    expect(note.folder_path).toBe("knowledge/TEC_Tecnologia/DEV_Desenvolvimento");
    note = await api.notes.archive(note.id, note.current_revision);
    expect(note.status).toBe("arquivada");
    expect((await api.notes.list({ status: "ativa" })).items.map((n) => n.id)).not.toContain(note.id);
  });

  it("arquivar, mover e renomear criam revisão manual do humano; links do rename são do sistema", async () => {
    let note = await api.notes.get(ID.attention);
    note = await api.notes.move(note.id, { folder_id: ID.folderTecDev }, note.current_revision);
    const renamed = await api.notes.rename(note.id, { slug: "2026-06-01_TEC_IA_CORE_atencao_v02" }, note.current_revision);
    note = await api.notes.archive(renamed.note.id, renamed.note.current_revision);
    const revs = await api.revisions.list(note.id);
    expect(revs.slice(-3).map((r) => [r.type, r.author])).toEqual([
      ["manual", "humano"],
      ["manual", "humano"],
      ["manual", "humano"],
    ]);
    const t = await api.revisions.list(ID.transformers);
    expect([t.at(-1)!.type, t.at(-1)!.author]).toEqual(["manual", "sistema"]);
  });

  it("GET /notes sem status devolve só ativas; status=arquivada lista as arquivadas", async () => {
    const n = await api.notes.get(ID.embeddings);
    await api.notes.archive(n.id, n.current_revision);
    expect((await api.notes.list()).items.map((x) => x.id)).not.toContain(n.id);
    expect((await api.notes.list({ status: "arquivada" })).items.map((x) => x.id)).toEqual([n.id]);
  });

  it("nota arquivada só aceita leitura, restaurar e desarquivar", async () => {
    let n = await api.notes.get(ID.embeddings);
    n = await api.notes.archive(n.id, n.current_revision);
    const rev = n.current_revision;
    for (const attempt of [
      () => api.notes.update(n.id, { body: "x" }, rev, { type: "manual" }),
      () => api.notes.move(n.id, { folder_id: ID.folderTecDev }, rev),
      () => api.notes.rename(n.id, { slug: "2026-06-11_TEC_IA_CORE_outro_v01" }, rev),
      () => api.notes.archive(n.id, rev),
    ]) {
      const err = await attempt().catch((e) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.message).toMatch(/nota arquivada/i);
    }
    expect((await api.notes.get(n.id)).status).toBe("arquivada");
    const restored = await api.revisions.restore(n.id, `${n.id}-r1`, rev);
    expect(restored.status).toBe("arquivada");
    const back = await api.notes.unarchive(n.id, restored.current_revision);
    expect(back.status).toBe("ativa");
    expect((await api.revisions.list(n.id)).at(-1)).toMatchObject({ type: "manual", author: "humano" });
    await expect(api.notes.unarchive(n.id, back.current_revision)).rejects.toBeInstanceOf(ConflictError);
  });

  it("wikilinks resolvem só dentro da mesma biblioteca", async () => {
    // `ideias-soltas` (rascunhos) escreve [[Epistemologia]], que existe só na second-brain
    const out = await api.links.outgoing(ID.ideas);
    expect(out.outgoing.find((l) => l.target_key === "Epistemologia")?.target_note_id).toBeNull();
    expect((await api.links.backlinks(ID.orphan)).backlinks).toEqual([]);
    expect((await api.links.resolve(ID.rascunhos, "Epistemologia")).note_id).toBeNull();
    expect((await api.links.resolve(ID.secondBrain, "Epistemologia")).note_id).toBe(ID.orphan);
  });

  it("pastas: criar, renomear (atualiza caminhos) e apagar", async () => {
    const f = await api.folders.create({ library_id: ID.secondBrain, parent_id: ID.folderTecIa, name: "LLM" });
    expect(f.path).toBe("knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial/LLM");
    await expect(
      api.folders.create({ library_id: ID.secondBrain, parent_id: ID.folderTecIa, name: "LLM" }),
    ).rejects.toBeInstanceOf(ConflictError);
    const renamed = await api.folders.update(f.id, { name: "Modelos" });
    expect(renamed.path).toBe("knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial/Modelos");
    await api.folders.delete(f.id);
    expect((await api.folders.list(ID.secondBrain)).map((x) => x.id)).not.toContain(f.id);
  });

  it("anexo, importação de dois .md com anexo e exportação", async () => {
    const att = await api.attachments.upload(new File(["oi"], "nota.txt", { type: "text/plain" }), {
      library_id: ID.rascunhos,
    });
    expect(att.size).toBe(2);
    const report = await api.importMarkdown({
      library_id: ID.secondBrain,
      folder_id: ID.folderTecIa,
      files: [
        new File(
          ["---\nid_criacao: 202611040001\ntipo: literatura\nfontes: []\ntags: [ia]\n---\n# A\n[[2026-11-04_TEC_IA_CORE_b_v01]] ![[fig-b.png]]"],
          "2026-11-04_TEC_IA_CORE_a_v01.md",
        ),
        new File(
          ["---\nid_criacao: 202611040002\ntipo: literatura\nfontes: []\ntags: []\n---\n# B\n[[2026-11-04_TEC_IA_CORE_a_v01]]"],
          "2026-11-04_TEC_IA_CORE_b_v01.md",
        ),
      ],
      attachments: [new File(["png"], "fig-b.png", { type: "image/png" })],
    });
    expect(report.errors).toEqual([]);
    expect(report.created).toHaveLength(2);
    expect(report.attachments.map((a) => a.name)).toEqual(["fig-b.png"]);
    expect(report.broken_links).toEqual([]);
    const a = report.created.find((n) => n.slug.endsWith("_a_v01"))!;
    const out = await api.links.outgoing(a.id);
    expect(out.outgoing[0].target_note_id).toBe(report.created.find((n) => n.slug.endsWith("_b_v01"))!.id);

    const zip = await api.export({ library_id: ID.secondBrain });
    expect(zip.filename).toBe("biblo-second-brain.zip");
  });

  it("clientes: token só na criação; revogar", async () => {
    const created = await api.clients.create({ name: "teste", scopes: ["ler"] });
    expect(created.token).toMatch(/^biblo_/);
    const list = await api.clients.list();
    expect(JSON.stringify(list)).not.toContain(created.token);
    await api.clients.revoke(created.client.id);
    expect((await api.clients.list()).find((c) => c.id === created.client.id)?.active).toBe(false);
  });
});

describe("mock server: falhas injetadas", () => {
  it("failNext devolve 401 e 403 tipados", async () => {
    mock.failNext({ path: /\/libraries$/, status: 401, detail: "Sessão expirada." }, { times: 2 });
    await expect(api.libraries.list()).rejects.toBeInstanceOf(UnauthorizedError);
    mock.failNext({ method: "POST", path: "/move", status: 403, detail: "Sem permissão." });
    const n = await api.notes.get(ID.embeddings);
    await expect(api.notes.move(n.id, { folder_id: ID.folderTecDev }, n.current_revision)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    // a falha é consumida: a próxima passa
    expect((await api.notes.move(n.id, { folder_id: ID.folderTecDev }, n.current_revision)).folder_id).toBe(ID.folderTecDev);
  });

  it("escrita sem If-Match é recusada com 428", async () => {
    const res = await mock.fetch(`/api/v1/notes/${ID.embeddings}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "x", save: { type: "manual" } }),
    });
    expect(res.status).toBe(428);
  });

  it("estado isolado por instância", async () => {
    const n = await api.notes.get(ID.embeddings);
    await api.notes.update(n.id, { body: "mudou" }, n.current_revision, { type: "manual" });
    const other = createApiV1({ fetch: createMockApi().fetch });
    expect((await other.notes.get(ID.embeddings)).body).not.toBe("mudou");
  });
});

describe("mock server: sessão humana", () => {
  it("por padrão a sessão já está aberta (testes dos outros tickets seguem iguais)", async () => {
    expect(await createSessionClient({ fetch: mock.fetch }).check()).toBe(true);
    expect(mock.session.authenticated).toBe(true);
  });

  it("sem sessão: a rota dá 401, o cliente sinaliza needsLogin; login com o token certo abre", async () => {
    const m = createMockApi({ authenticated: false, token: "certo" });
    const onNeedsLogin = vi.fn();
    const a = createApiV1({ fetch: m.fetch, onNeedsLogin });
    await expect(a.libraries.list()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(onNeedsLogin).toHaveBeenCalledTimes(1);
    await expect(a.session.login("errado")).rejects.toMatchObject({ status: 401, message: "Token de sessão inválido." });
    await a.session.login("certo");
    expect(m.session.authenticated).toBe(true);
    expect(await a.libraries.list()).toHaveLength(2);
  });

  it("expire() simula a expiração: o próximo pedido dá 401 e sinaliza needsLogin", async () => {
    const onNeedsLogin = vi.fn();
    const a = createApiV1({ fetch: mock.fetch, onNeedsLogin });
    await a.libraries.list();
    mock.session.expire();
    await expect(a.libraries.list()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(onNeedsLogin).toHaveBeenCalledTimes(1);
  });

  it("logout fecha a sessão", async () => {
    await api.session.logout();
    expect(mock.session.authenticated).toBe(false);
    expect(await api.session.check()).toBe(false);
  });

  it("422 para corpo inválido e 429 com Retry-After depois de 5 erros", async () => {
    const m = createMockApi({ authenticated: false, token: "certo" });
    const res = await m.fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(422);
    const s = createSessionClient({ fetch: m.fetch });
    for (let i = 0; i < 5; i++) await expect(s.login("errado")).rejects.toMatchObject({ status: 401 });
    const err = await s.login("certo").catch((e) => e);
    expect(err).toBeInstanceOf(TooManyRequestsError);
    expect(err.retryAfter).toBe(60);
  });

  it("POST, PATCH e PUT sem Content-Type JSON (e sem multipart) são recusados com 415", async () => {
    const n = await api.notes.get(ID.embeddings);
    const res = await mock.fetch(`/api/v1/notes/${n.id}/move`, {
      method: "POST",
      headers: { "If-Match": `"${n.current_revision}"` },
      body: JSON.stringify({ folder_id: null }),
    });
    expect(res.status).toBe(415);
    const login = await mock.fetch("/api/session", { method: "POST", body: JSON.stringify({ token: "x" }) });
    expect(login.status).toBe(415);
    const patch = await mock.fetch(`/api/v1/notes/${n.id}`, {
      method: "PATCH",
      headers: { "If-Match": `"${n.current_revision}"` },
      body: JSON.stringify({ body: "x", save: { type: "manual" } }),
    });
    expect(patch.status).toBe(415);
    const put = await mock.fetch(`/api/v1/notes/${n.id}`, { method: "PUT", body: "{}" });
    expect(put.status).toBe(415);
    // DELETE e GET não exigem corpo JSON
    expect((await mock.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
  });
});

describe("mock server: paginação de GET /notes (igual ao servidor)", () => {
  const many = () => {
    const f = createMockApi().db;
    const base = f.notes.find((n) => n.library_id === ID.rascunhos) ?? f.notes[0];
    for (let i = 0; i < 1100; i++) f.notes.push({ ...structuredClone(base), id: `extra-${i}`, slug: `extra-${i}`, title: `Extra ${i}` });
    return f;
  };

  it("sem limit devolve no máximo 100 e o total de verdade", async () => {
    const a = createApiV1({ fetch: createMockApi({ seed: many }).fetch });
    const page = await a.notes.list({});
    expect(page.items).toHaveLength(100);
    expect(page.total).toBeGreaterThan(1100);
  });

  it("limit até 1000 e offset paginam pelo total", async () => {
    const a = createApiV1({ fetch: createMockApi({ seed: many }).fetch });
    const first = await a.notes.list({ limit: 1000 });
    expect(first.items).toHaveLength(1000);
    const rest = await a.notes.list({ limit: 1000, offset: 1000 });
    expect(first.items.length + rest.items.length).toBe(first.total);
    expect(rest.items[0].id).not.toBe(first.items[0].id);
  });

  it("limit fora de 1..1000 ou offset negativo: 422 com loc de query", async () => {
    for (const q of [{ limit: 1001 }, { limit: 0 }, { offset: -1 }]) {
      const err = await api.notes.list(q).catch((e) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.fields[0].field).toBe(Object.keys(q)[0]);
    }
  });
});
