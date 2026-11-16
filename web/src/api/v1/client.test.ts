import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createSessionClient, NEEDS_LOGIN_EVENT, TooManyRequestsError } from "./client";
import * as v1 from "./index";
import {
  ApiV1Error,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  PayloadTooLargeError,
  UnauthorizedError,
  ValidationError,
} from "./errors";
import { MAX_ATTACHMENT_BYTES, type NoteRevision } from "./types";

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: BodyInit | null | undefined;
  credentials?: RequestCredentials;
  signal?: AbortSignal | null;
}

const sessionOk = () => jsonRes({ authenticated: true });

/** fetch falso que grava as chamadas e responde com a fila de respostas (a sessão diz `authenticated: true` sempre). */
function recorder(...responses: Array<Response | (() => Response)>) {
  const calls: Call[] = [];
  const queue = [...responses];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    if (url === "/api/session") return sessionOk();
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body,
      credentials: init.credentials,
      signal: init.signal,
    });
    const next = queue.shift();
    if (!next) return jsonRes({});
    return typeof next === "function" ? next() : next;
  };
  return { calls, fetch: fetchFn as typeof fetch };
}

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const REV: NoteRevision = {
  id: "n1-r4",
  note_id: "n1",
  number: 4,
  author: "vegapunk",
  type: "entrega",
  label: null,
  message: null,
  created_at: "2026-11-01T10:00:00Z",
  body: "corpo deles",
  frontmatter: { tipo: "literatura" },
};

describe("transporte", () => {
  it("confere a sessão (GET /api/session) uma vez só", async () => {
    let sessions = 0;
    const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (String(input) === "/api/session") {
        sessions++;
        expect(init.method ?? "GET").toBe("GET");
        expect(init.credentials).toBe("same-origin");
        return sessionOk();
      }
      return jsonRes([]);
    }) as typeof fetch;
    const api = createApiV1({ fetch: fetchFn });
    await api.libraries.list();
    await api.taxonomy.get();
    expect(sessions).toBe(1);
  });

  it("usa a base configurada", async () => {
    const r = recorder(jsonRes([]));
    await createApiV1({ fetch: r.fetch, baseUrl: "http://127.0.0.1:6111/api/v1" }).libraries.list();
    expect(r.calls[0].url).toBe("http://127.0.0.1:6111/api/v1/libraries");
    expect(r.calls[0].credentials).toBe("same-origin");
  });

  it("reset() esquece a sessão conferida: a próxima chamada confere de novo (logout)", async () => {
    let sessions = 0;
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input) === "/api/session") {
        sessions++;
        return sessionOk();
      }
      return jsonRes([]);
    }) as typeof fetch;
    const api = createApiV1({ fetch: fetchFn });
    await api.libraries.list();
    api.reset();
    await api.libraries.list();
    expect(sessions).toBe(2);
  });

  it("sem sessão (session: null) não chama /api/session", async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return jsonRes([]);
    }) as typeof fetch;
    await createApiV1({ fetch: fetchFn, sessionUrl: null }).libraries.list();
    expect(urls).toEqual(["/api/v1/libraries"]);
  });
});

describe("serialização", () => {
  it("monta a query sem campos vazios", async () => {
    const r = recorder(jsonRes({ items: [], total: 0 }));
    const api = createApiV1({ fetch: r.fetch });
    await api.notes.list({ library_id: "lib 1", q: "transformers & co", tag: undefined, limit: 20 });
    expect(r.calls[0].url).toBe("/api/v1/notes?library_id=lib+1&q=transformers+%26+co&limit=20");
  });

  it("cria nota com JSON e sem If-Match", async () => {
    const r = recorder(jsonRes({ id: "n9" }, 201));
    const api = createApiV1({ fetch: r.fetch });
    await api.notes.create({
      library_id: "lib",
      folder_id: "f1",
      slug: "x",
      title: "X",
      frontmatter: { tags: [] },
      body: "# X",
      save: { type: "manual" },
    });
    const c = r.calls[0];
    expect(c.method).toBe("POST");
    expect(c.url).toBe("/api/v1/notes");
    expect(c.headers.get("Content-Type")).toBe("application/json");
    expect(c.headers.has("If-Match")).toBe(false);
    expect(JSON.parse(String(c.body))).toEqual({
      library_id: "lib",
      folder_id: "f1",
      slug: "x",
      title: "X",
      frontmatter: { tags: [] },
      body: "# X",
      save: { type: "manual" },
    });
  });

  it("PATCH leva a opção de salvamento no corpo e o If-Match entre aspas", async () => {
    const r = recorder(jsonRes({ id: "n1", current_revision: 6 }));
    const api = createApiV1({ fetch: r.fetch });
    await api.notes.update("n1", { body: "novo" }, 5, { type: "nomeada", label: "v-prova", message: "antes da prova" });
    const c = r.calls[0];
    expect(c.method).toBe("PATCH");
    expect(c.url).toBe("/api/v1/notes/n1");
    expect(c.headers.get("If-Match")).toBe('"5"');
    expect(JSON.parse(String(c.body))).toEqual({
      body: "novo",
      save: { type: "nomeada", label: "v-prova", message: "antes da prova" },
    });
  });

  it("toda escrita sobre nota existente manda If-Match", async () => {
    const r = recorder();
    const api = createApiV1({ fetch: r.fetch });
    await api.notes.archive("n1", 3);
    await api.notes.move("n1", { folder_id: "f2" }, 3);
    await api.notes.rename("n1", { slug: "novo", dry_run: true }, 3);
    await api.revisions.restore("n1", "n1-r2", 3);
    expect(r.calls.map((c) => [c.method, c.url, c.headers.get("If-Match")])).toEqual([
      ["DELETE", "/api/v1/notes/n1", '"3"'],
      ["POST", "/api/v1/notes/n1/move", '"3"'],
      ["POST", "/api/v1/notes/n1/rename", '"3"'],
      ["POST", "/api/v1/notes/n1/restore/n1-r2", '"3"'],
    ]);
    expect(JSON.parse(String(r.calls[2].body))).toEqual({ slug: "novo", dry_run: true });
  });

  it("codifica ids nos caminhos", async () => {
    const r = recorder();
    await createApiV1({ fetch: r.fetch }).notes.get("a/b?c");
    expect(r.calls[0].url).toBe("/api/v1/notes/a%2Fb%3Fc");
  });

  it("diff, revisões, grafo e busca usam os parâmetros do contrato", async () => {
    const r = recorder();
    const api = createApiV1({ fetch: r.fetch });
    await api.revisions.list("n1");
    await api.revisions.get("n1-r2");
    await api.revisions.diff("n1", 2, 5);
    await api.graph.local("n1", 2);
    await api.graph.global({ area: "TEC", tag: "ia" });
    await api.search.query({ q: "atenção", library_id: "lib", limit: 5 });
    await api.links.outgoing("n1");
    await api.links.backlinks("n1");
    await api.links.resolve("lib", "Transformers");
    await api.tags.list({ library_id: "lib" });
    await api.deliveries.list({ limit: 10 });
    await api.libraries.tree("lib");
    expect(r.calls.map((c) => c.url)).toEqual([
      "/api/v1/notes/n1/revisions",
      "/api/v1/revisions/n1-r2",
      "/api/v1/notes/n1/diff?from=2&to=5",
      "/api/v1/graph/local?note_id=n1&depth=2",
      "/api/v1/graph?area=TEC&tag=ia",
      "/api/v1/search?q=aten%C3%A7%C3%A3o&library_id=lib&limit=5",
      "/api/v1/notes/n1/links",
      "/api/v1/notes/n1/backlinks",
      "/api/v1/links/resolve?library_id=lib&target=Transformers",
      "/api/v1/tags?library_id=lib",
      "/api/v1/deliveries?limit=10",
      "/api/v1/libraries/lib/tree",
    ]);
  });

  it("anexo vai como multipart com os metadados", async () => {
    const r = recorder(jsonRes({ id: "a1" }, 201));
    const file = new File(["png"], "fig.png", { type: "image/png" });
    await createApiV1({ fetch: r.fetch }).attachments.upload(file, { library_id: "lib", note_id: "n1" });
    const c = r.calls[0];
    expect(c.url).toBe("/api/v1/attachments");
    expect(c.method).toBe("POST");
    expect(c.headers.has("Content-Type")).toBe(false); // o navegador define o boundary
    const form = c.body as FormData;
    expect(form.get("library_id")).toBe("lib");
    expect(form.get("note_id")).toBe("n1");
    expect((form.get("file") as File).name).toBe("fig.png");
  });

  it("recusa anexo acima de 50 MB sem chamar a API", async () => {
    const r = recorder();
    const big = { name: "video.mp4", size: MAX_ATTACHMENT_BYTES + 1, type: "video/mp4" } as File;
    await expect(createApiV1({ fetch: r.fetch }).attachments.upload(big, { library_id: "lib" })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
    expect(r.calls).toHaveLength(0);
  });

  it("importação de markdown manda vários arquivos e anexos", async () => {
    const r = recorder(jsonRes({ created: [], attachments: [], broken_links: [], errors: [] }));
    await createApiV1({ fetch: r.fetch }).importMarkdown({
      library_id: "lib",
      folder_id: null,
      files: [new File(["# a"], "a.md"), new File(["# b"], "b.md")],
      attachments: [new File(["x"], "fig.png")],
    });
    const form = r.calls[0].body as FormData;
    expect(r.calls[0].url).toBe("/api/v1/import/markdown");
    expect(form.getAll("files").map((f) => (f as File).name)).toEqual(["a.md", "b.md"]);
    expect(form.getAll("attachments").map((f) => (f as File).name)).toEqual(["fig.png"]);
    expect(form.get("library_id")).toBe("lib");
    expect(form.has("folder_id")).toBe(false);
  });

  it("exportação devolve o zip e o nome do Content-Disposition", async () => {
    const r = recorder(
      new Response("PK", {
        status: 200,
        headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="biblo-2026.zip"' },
      }),
    );
    const out = await createApiV1({ fetch: r.fetch }).export({ library_id: "lib" });
    expect(out.filename).toBe("biblo-2026.zip");
    expect(await out.blob.text()).toBe("PK");
    expect(JSON.parse(String(r.calls[0].body))).toEqual({ library_id: "lib" });
  });

  it("importação recusa anexo acima de 50 MB sem chamar a API", async () => {
    const r = recorder();
    const big = { name: "video.mp4", size: MAX_ATTACHMENT_BYTES + 1, type: "video/mp4" } as File;
    const err = await createApiV1({ fetch: r.fetch })
      .importMarkdown({ library_id: "lib", folder_id: null, files: [new File(["# a"], "a.md")], attachments: [big] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect(err.message).toContain("video.mp4");
    expect(r.calls).toHaveLength(0);
  });

  it("todos os GETs aceitam signal", async () => {
    const r = recorder();
    const api = createApiV1({ fetch: r.fetch });
    const signal = new AbortController().signal;
    const o = { signal };
    await Promise.all([
      api.notes.list({}, o),
      api.notes.get("n", o),
      api.revisions.list("n", o),
      api.revisions.get("r", o),
      api.revisions.diff("n", 1, 2, o),
      api.folders.list("l", o),
      api.libraries.list(o),
      api.libraries.get("l", o),
      api.libraries.tree("l", o),
      api.attachments.list({}, o),
      api.tags.list({}, o),
      api.links.outgoing("n", o),
      api.links.backlinks("n", o),
      api.links.resolve("l", "t", o),
      api.graph.local("n", 1, o),
      api.graph.global({}, o),
      api.search.query({ q: "x" }, o),
      api.deliveries.list({}, o),
      api.taxonomy.get(o),
      api.clients.list(o),
    ]);
    expect(r.calls).toHaveLength(20);
    expect(r.calls.every((c) => c.method === "GET" && c.signal === signal)).toBe(true);
  });

  it("desarquivar manda If-Match", async () => {
    const r = recorder();
    await createApiV1({ fetch: r.fetch }).notes.unarchive("n1", 4);
    expect([r.calls[0].method, r.calls[0].url, r.calls[0].headers.get("If-Match")]).toEqual([
      "POST",
      "/api/v1/notes/n1/unarchive",
      '"4"',
    ]);
  });

  it("POST sem corpo (desarquivar, restaurar) manda {} como JSON", async () => {
    const r = recorder();
    const api = createApiV1({ fetch: r.fetch });
    await api.notes.unarchive("n1", 4);
    await api.revisions.restore("n1", "n1-r2", 4);
    for (const c of r.calls) {
      expect(c.headers.get("Content-Type")).toBe("application/json");
      expect(c.body).toBe("{}");
    }
  });

  it("todo POST leva Content-Type JSON ou é multipart", async () => {
    const r = recorder();
    const api = createApiV1({ fetch: r.fetch });
    await api.notes.create({ library_id: "l", slug: "x", title: "X", frontmatter: {}, body: "", save: { type: "manual" } } as never);
    await api.notes.unarchive("n1", 1);
    await api.notes.move("n1", { folder_id: null }, 1);
    await api.notes.rename("n1", { slug: "y" }, 1);
    await api.revisions.restore("n1", "r", 1);
    await api.folders.create({ library_id: "l", name: "f" } as never);
    await api.libraries.create({ name: "L", slug: "l" } as never);
    await api.export({});
    await api.clients.create({ name: "c", scopes: ["ler"] });
    await api.attachments.upload(new File(["x"], "x.txt"), { library_id: "l" });
    const posts = r.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(10);
    for (const c of posts) {
      const ok = c.body instanceof FormData || c.headers.get("Content-Type") === "application/json";
      expect(ok, c.url).toBe(true);
    }
  });

  it("ConflictError do v1 também sai como ConflictErrorV1", () => {
    expect(v1.ConflictErrorV1).toBe(ConflictError);
  });

  it("URL do anexo não chama a rede", () => {
    const r = recorder();
    expect(createApiV1({ fetch: r.fetch }).attachments.url("a 1")).toBe("/api/v1/attachments/a%201/content");
    expect(r.calls).toHaveLength(0);
  });
});

describe("erros tipados", () => {
  it("409 vira ConflictError com a revisão atual", async () => {
    const r = recorder(jsonRes({ detail: { message: "A nota mudou.", current: REV } }, 409));
    const err = await createApiV1({ fetch: r.fetch })
      .notes.update("n1", { body: "meu" }, 3, { type: "manual" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err).toBeInstanceOf(ApiV1Error);
    expect(err.status).toBe(409);
    expect(err.message).toBe("A nota mudou.");
    expect(err.current).toEqual(REV);
    expect(err.sentRevision).toBe(3);
  });

  it("409 sem revisão (ex.: pasta com nome repetido) tem current nulo", async () => {
    const r = recorder(jsonRes({ detail: "Já existe uma pasta com esse nome." }, 409));
    const err = await createApiV1({ fetch: r.fetch })
      .folders.create({ library_id: "l", parent_id: null, name: "x" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.current).toBeNull();
    expect(err.message).toBe("Já existe uma pasta com esse nome.");
  });

  it("422 do FastAPI vira ValidationError com os campos", async () => {
    const r = recorder(
      jsonRes(
        {
          detail: [
            { loc: ["body", "area"], msg: "Área 'XYZ' não existe na taxonomia.", type: "contrato.area" },
            { loc: ["body", "frontmatter", "tipo"], msg: "Value error, Campo obrigatório.", type: "value_error" },
          ],
        },
        422,
      ),
    );
    const err = await createApiV1({ fetch: r.fetch })
      .notes.create({ library_id: "l", folder_id: null, slug: "s", title: "t", frontmatter: {}, body: "" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.fields).toEqual([
      { field: "area", message: "Área 'XYZ' não existe na taxonomia.", type: "contrato.area" },
      { field: "frontmatter.tipo", message: "Campo obrigatório.", type: "value_error" },
    ]);
    expect(err.messageFor("area")).toBe("Área 'XYZ' não existe na taxonomia.");
    expect(err.messageFor("subarea")).toBeUndefined();
    expect(err.message).toBe("Área 'XYZ' não existe na taxonomia.; Campo obrigatório.");
  });

  it("422 com detail em texto vira ValidationError sem campos", async () => {
    const r = recorder(jsonRes({ detail: "Slug fora do padrão." }, 422));
    const err = await createApiV1({ fetch: r.fetch }).taxonomy.get().catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.fields).toEqual([]);
    expect(err.message).toBe("Slug fora do padrão.");
  });

  it("401 depois do login sinaliza needsLogin e não tenta abrir a sessão de novo", async () => {
    let sessions = 0;
    let calls = 0;
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input) === "/api/session") {
        sessions++;
        return sessionOk();
      }
      calls++;
      return jsonRes({ detail: "Sessão inválida." }, 401);
    }) as typeof fetch;
    const onNeedsLogin = vi.fn();
    const api = createApiV1({ fetch: fetchFn, onNeedsLogin });
    const err = await api.libraries.list().catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(err.status).toBe(401);
    expect(calls).toBe(1);
    expect(sessions).toBe(1);
    expect(onNeedsLogin).toHaveBeenCalledTimes(1);
    // depois do 401 a sessão é conferida de novo na próxima chamada
    await api.libraries.list().catch(() => undefined);
    expect(sessions).toBe(2);
  });

  it("sessão não autenticada: sinaliza needsLogin sem chamar a rota", async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (String(input) === "/api/session") return jsonRes({ authenticated: false });
      return jsonRes([]);
    }) as typeof fetch;
    const onNeedsLogin = vi.fn();
    const err = await createApiV1({ fetch: fetchFn, onNeedsLogin }).libraries.list().catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(urls).toEqual(["/api/session"]);
    expect(onNeedsLogin).toHaveBeenCalledTimes(1);
  });

  it("sem onNeedsLogin, dispara o evento global biblo:needs-login", async () => {
    const fetchFn = (async () => jsonRes({ authenticated: false })) as typeof fetch;
    const listener = vi.fn();
    window.addEventListener(NEEDS_LOGIN_EVENT, listener);
    try {
      await createApiV1({ fetch: fetchFn }).libraries.list().catch(() => undefined);
    } finally {
      window.removeEventListener(NEEDS_LOGIN_EVENT, listener);
    }
    expect(NEEDS_LOGIN_EVENT).toBe("biblo:needs-login");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("cliente com token (sessionUrl: null): 401 não sinaliza needsLogin", async () => {
    const onNeedsLogin = vi.fn();
    const fetchFn = (async () => jsonRes({ detail: "Token revogado." }, 401)) as typeof fetch;
    const err = await createApiV1({ fetch: fetchFn, sessionUrl: null, onNeedsLogin }).libraries.list().catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(onNeedsLogin).not.toHaveBeenCalled();
  });

  it("falha ao conferir a sessão (API fora) vira ApiV1Error e não pede login", async () => {
    const onNeedsLogin = vi.fn();
    const fetchFn = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
    const err = await createApiV1({ fetch: fetchFn, onNeedsLogin }).libraries.list().catch((e) => e);
    expect(err).toBeInstanceOf(ApiV1Error);
    expect(err.status).toBe(502);
    expect(onNeedsLogin).not.toHaveBeenCalled();
  });

  it("403 vira ForbiddenError com a mensagem do escopo", async () => {
    const r = recorder(jsonRes({ detail: "O escopo 'publicar' não permite mover notas." }, 403));
    const err = await createApiV1({ fetch: r.fetch })
      .notes.move("n1", { folder_id: "f" }, 1)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.message).toBe("O escopo 'publicar' não permite mover notas.");
  });

  it("404, 413 e outros status", async () => {
    const r = recorder(
      jsonRes({ detail: "Nota não encontrada." }, 404),
      jsonRes({ detail: "Anexo acima de 50 MB." }, 413),
      new Response("boom", { status: 500, statusText: "Internal Server Error" }),
    );
    const api = createApiV1({ fetch: r.fetch });
    const e404 = await api.notes.get("x").catch((e) => e);
    const e413 = await api.attachments.upload(new File(["x"], "x.bin"), { library_id: "l" }).catch((e) => e);
    const e500 = await api.notes.get("y").catch((e) => e);
    expect(e404).toBeInstanceOf(NotFoundError);
    expect(e404.message).toBe("Nota não encontrada.");
    expect(e413).toBeInstanceOf(PayloadTooLargeError);
    expect(e500).toBeInstanceOf(ApiV1Error);
    expect(e500.status).toBe(500);
    expect(e500.message).toBe("Erro 500");
  });
});

describe("sessão humana (login com o token)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("check: GET /api/session devolve authenticated", async () => {
    const r = recorder();
    const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      r.calls.push({ url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body, credentials: init.credentials });
      return jsonRes({ authenticated: false });
    }) as typeof fetch;
    const s = createSessionClient({ fetch: fetchFn });
    expect(await s.check()).toBe(false);
    expect(r.calls[0]).toMatchObject({ url: "/api/session", method: "GET", credentials: "same-origin" });
  });

  it("login: POST JSON {token} na mesma origem; 204 resolve", async () => {
    const calls: Call[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body, credentials: init.credentials });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await createSessionClient({ fetch: fetchFn }).login("segredo-123");
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("/api/session");
    expect(calls[0].credentials).toBe("same-origin");
    expect(calls[0].headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(calls[0].body))).toEqual({ token: "segredo-123" });
  });

  it("login: 401 vira UnauthorizedError com a mensagem do servidor", async () => {
    const fetchFn = (async () => jsonRes({ detail: "Token de sessão inválido." }, 401)) as typeof fetch;
    const err = await createSessionClient({ fetch: fetchFn }).login("x").catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(err.message).toBe("Token de sessão inválido.");
  });

  it("login: 429 vira TooManyRequestsError com retryAfter em segundos (número ou data HTTP)", async () => {
    const secs = (async () => jsonRes({ detail: "Muitas tentativas." }, 429, { "Retry-After": "42" })) as typeof fetch;
    const e1 = await createSessionClient({ fetch: secs }).login("x").catch((e) => e);
    expect(e1).toBeInstanceOf(TooManyRequestsError);
    expect(e1.status).toBe(429);
    expect(e1.retryAfter).toBe(42);
    expect(e1.message).toBe("Muitas tentativas.");

    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 10, 4, 12, 0, 0));
    const date = (async () =>
      jsonRes({ detail: "x" }, 429, { "Retry-After": new Date(Date.UTC(2026, 10, 4, 12, 1, 30)).toUTCString() })) as typeof fetch;
    expect((await createSessionClient({ fetch: date }).login("x").catch((e) => e)).retryAfter).toBe(90);

    const none = (async () => jsonRes({ detail: "x" }, 429)) as typeof fetch;
    expect((await createSessionClient({ fetch: none }).login("x").catch((e) => e)).retryAfter).toBeNull();
  });

  it("login: 422 e 403 viram os erros tipados", async () => {
    const e422 = await createSessionClient({ fetch: (async () => jsonRes({ detail: [{ loc: ["body", "token"], msg: "Field required" }] }, 422)) as typeof fetch })
      .login("")
      .catch((e) => e);
    expect(e422).toBeInstanceOf(ValidationError);
    const e403 = await createSessionClient({ fetch: (async () => jsonRes({ detail: "Origem não permitida." }, 403)) as typeof fetch })
      .login("x")
      .catch((e) => e);
    expect(e403).toBeInstanceOf(ForbiddenError);
  });

  it("logout: DELETE /api/session", async () => {
    const calls: Call[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body, credentials: init.credentials });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await createSessionClient({ fetch: fetchFn }).logout();
    expect(calls.map((c) => [c.method, c.url, c.credentials])).toEqual([["DELETE", "/api/session", "same-origin"]]);
  });

  it("o cliente v1 expõe a sessão em api.session", async () => {
    const fetchFn = (async () => jsonRes({ authenticated: true })) as typeof fetch;
    expect(await createApiV1({ fetch: fetchFn }).session.check()).toBe(true);
  });

  it("nada é gravado em localStorage/sessionStorage", async () => {
    localStorage.clear();
    sessionStorage.clear();
    const fetchFn = (async () => new Response(null, { status: 204 })) as typeof fetch;
    await createSessionClient({ fetch: fetchFn }).login("segredo-123");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});
