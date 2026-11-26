import { describe, expect, it } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../api/v1";
import {
  createV1LinkResolver,
  extractSection,
  findWikilinks,
  parseWikilink,
  safeHref,
  wikilinkLabel,
} from "./wikilinks";

describe("parseWikilink", () => {
  it("separa alvo, seção e apelido", () => {
    expect(parseWikilink("nota")).toEqual({ target: "nota", section: null, alias: null });
    expect(parseWikilink("nota#Seção 2")).toEqual({ target: "nota", section: "Seção 2", alias: null });
    expect(parseWikilink("nota|apelido")).toEqual({ target: "nota", section: null, alias: "apelido" });
    expect(parseWikilink(" nota # Dados | o modelo ")).toEqual({ target: "nota", section: "Dados", alias: "o modelo" });
  });

  it("rótulo: apelido, senão nota > seção, senão a nota", () => {
    expect(wikilinkLabel(parseWikilink("n#s|a"))).toBe("a");
    expect(wikilinkLabel(parseWikilink("n#s"))).toBe("n > s");
    expect(wikilinkLabel(parseWikilink("n"))).toBe("n");
  });
});

describe("findWikilinks", () => {
  it("acha links e embeds com posição, ignorando código", () => {
    const text = "Veja [[a#s|b]] e ![[img.png]] mas não `[[c]]`.";
    const found = findWikilinks(text);
    expect(found.map((f) => [f.target, f.embed, text.slice(f.from, f.to)])).toEqual([
      ["a", false, "[[a#s|b]]"],
      ["img.png", true, "![[img.png]]"],
    ]);
  });

  it("não atravessa linhas nem aceita alvo vazio", () => {
    expect(findWikilinks("[[a\nb]] [[]] [[ ]]")).toEqual([]);
  });
});

describe("safeHref (CA9)", () => {
  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " java\tscript:alert(1)",
    "java&#x09;script:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "vbscript:msgbox",
    "file:///etc/passwd",
    "//evil.example/x",
    "\\\\evil.example\\x",
    "/\\evil.example",
  ])("recusa %s", (url) => {
    expect(safeHref(url)).toBeNull();
  });

  it.each([
    ["https://example.org/a?b=1", "https://example.org/a?b=1"],
    ["http://example.org", "http://example.org"],
    ["mailto:a@b.c", "mailto:a@b.c"],
    ["#secao", "#secao"],
    ["assets/x.png", "assets/x.png"],
  ])("aceita %s", (url, out) => {
    expect(safeHref(url)).toBe(out);
  });
});

describe("extractSection", () => {
  const body = "# T\nintro\n## Encoder\nlinha 1\n### Sub\nlinha 2\n## Decoder\nfim";
  it("devolve do título até o próximo título de nível igual ou maior", () => {
    expect(extractSection(body, "Encoder")).toBe("## Encoder\nlinha 1\n### Sub\nlinha 2");
  });
  it("compara sem caixa e ignora título dentro de código", () => {
    expect(extractSection("```\n## X\n```\n## x\nok", "X")).toBe("## x\nok");
  });
  it("seção inexistente → null; sem seção → corpo inteiro", () => {
    expect(extractSection(body, "Nada")).toBeNull();
    expect(extractSection(body, null)).toBe(body);
  });
});

describe("createV1LinkResolver (contrato do ED-T01: wikilinks por biblioteca)", () => {
  const setup = () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch, sessionUrl: null });
    return { mock, api };
  };

  it("resolve só dentro da biblioteca", async () => {
    const { api } = setup();
    const sb = createV1LinkResolver(api, FIXTURE_IDS.secondBrain);
    expect(await sb.resolve("Embeddings vetoriais")).toBe(FIXTURE_IDS.embeddings);
    expect(await sb.resolve("nota-inexistente")).toBeNull();
    const rasc = createV1LinkResolver(api, FIXTURE_IDS.rascunhos);
    expect(await rasc.resolve("Embeddings vetoriais")).toBeNull();
  });

  it("outra biblioteca pelo prefixo: resolve e sugere com `slug/` (item 9); o local ganha", async () => {
    const { api } = setup();
    const rasc = createV1LinkResolver(api, FIXTURE_IDS.rascunhos);
    expect(await rasc.resolve("second-brain/Embeddings vetoriais")).toBe(FIXTURE_IDS.embeddings);
    expect(await rasc.resolve("biblioteca-que-nao-existe/Embeddings vetoriais")).toBeNull();
    const items = await rasc.suggest("second-brain/embed");
    expect(items.map((i) => i.key)).toContain(`second-brain/${(await api.notes.get(FIXTURE_IDS.embeddings)).slug}`);
    expect(items.every((i) => i.key.startsWith("second-brain/"))).toBe(true);
    const sb = createV1LinkResolver(api, FIXTURE_IDS.secondBrain);
    expect(await sb.resolve("rascunhos/Embeddings vetoriais")).toBe(FIXTURE_IDS.embeddings); // local ganha
  });

  it("guarda em cache: a segunda resolução não chama a API", async () => {
    const { api, mock } = setup();
    const r = createV1LinkResolver(api, FIXTURE_IDS.secondBrain);
    await r.resolve("Embeddings vetoriais");
    const n = mock.calls.length;
    await r.resolve("embeddings vetoriais");
    expect(mock.calls.length).toBe(n);
  });

  it("sugere notas da biblioteca por título e slug (autocomplete de [[)", async () => {
    const { api, mock } = setup();
    const r = createV1LinkResolver(api, FIXTURE_IDS.secondBrain);
    const items = await r.suggest("embed");
    expect(items.map((i) => i.title)).toContain("Embeddings vetoriais");
    expect(mock.calls.at(-1)?.path).toContain(`library_id=${FIXTURE_IDS.secondBrain}`);
  });

  it("embute a seção de outra nota (transclusão)", async () => {
    const { api } = setup();
    const r = createV1LinkResolver(api, FIXTURE_IDS.secondBrain);
    const e = await r.embed("Embeddings vetoriais", "Definição");
    expect(e).toMatchObject({ kind: "note", noteId: FIXTURE_IDS.embeddings });
    expect(e.kind === "note" && e.markdown).toMatch(/^## Definição\nUm embedding mapeia/);
  });

  it("embute imagem pelo anexo da biblioteca e marca o resto como arquivo ou ausente", async () => {
    const { api } = setup();
    const r = createV1LinkResolver(api, FIXTURE_IDS.secondBrain);
    const img = await r.embed("diagrama-transformers.png", null);
    expect(img).toMatchObject({ kind: "image" });
    expect(img.kind === "image" && img.src).toMatch(/^\/api\/v1\/attachments\//);
    expect(await r.embed("nada.png", null)).toEqual({ kind: "missing", target: "nada.png" });
    expect(await r.embed("nota-inexistente", null)).toEqual({ kind: "missing", target: "nota-inexistente" });
    expect(await r.embed("Embeddings vetoriais", "Sem essa")).toEqual({ kind: "missing", target: "Embeddings vetoriais#Sem essa" });
  });
});
