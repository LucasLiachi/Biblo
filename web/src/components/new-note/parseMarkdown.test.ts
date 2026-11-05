import { describe, expect, it } from "vitest";

import { parsePastedMarkdown } from "./parseMarkdown";

describe("parsePastedMarkdown (parser próprio do colar markdown)", () => {
  it("lê listas em bloco, CRLF, BOM e aspas, que o parser do mock ignora", () => {
    const text = [
      "﻿---",
      "id_criacao: 202611041000",
      "tipo: permanente",
      "fontes:",
      '  - "https://example.org/a"',
      "  - recursos/TEC/IA/a.pdf",
      "tags:",
      "  - ia",
      "  - redes",
      "---",
      "# Título H1",
      "Corpo.",
    ].join("\r\n");
    const r = parsePastedMarkdown(text);
    expect(r.frontmatter).toEqual({
      id_criacao: 202611041000,
      tipo: "permanente",
      fontes: ["https://example.org/a", "recursos/TEC/IA/a.pdf"],
      tags: ["ia", "redes"],
    });
    expect(r.body.startsWith("# Título H1")).toBe(true);
    expect(r.title).toBe("Título H1");
  });

  it("aceita listas em linha, fecha com ... e extrai título do cabeçalho do CONTRATO", () => {
    const r = parsePastedMarkdown("---\ntags: [a, 'b']\nfontes: []\n...\n> **Título:** Redes\n\ntexto");
    expect(r.frontmatter).toEqual({ tags: ["a", "b"], fontes: [] });
    expect(r.title).toBe("Redes");
  });

  it("sem frontmatter devolve o texto inteiro como corpo", () => {
    const r = parsePastedMarkdown("só texto");
    expect(r.frontmatter).toEqual({});
    expect(r.body).toBe("só texto");
    expect(r.title).toBeNull();
  });
});
