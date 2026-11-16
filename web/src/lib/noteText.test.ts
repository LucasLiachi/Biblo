import { describe, expect, it } from "vitest";

import { parseNoteText, serializeNote } from "./noteText";

describe("noteText: ida e volta do frontmatter", () => {
  it("preserva bool, null, número, lista com vírgula, lista numérica e objeto", () => {
    const fm = {
      id_criacao: "2026-06-12",
      ativo: true,
      off: false,
      nada: null,
      n: 3,
      s: "true",
      num_texto: "42",
      lista: [1, 2],
      fontes: ["a, b", "c"],
      vazia: [],
      obj: { x: 1, y: ["z"] },
      tipo: "permanente",
      titulo: "Dois: pontos # e \"aspas\"",
    };
    const parsed = parseNoteText(serializeNote(fm, "corpo\n"));
    expect(parsed.frontmatter).toEqual(fm);
    expect(parsed.body).toBe("corpo\n");
  });
  it("sem frontmatter: só o corpo", () => {
    expect(serializeNote({}, "x")).toBe("x");
    expect(parseNoteText("x").frontmatter).toEqual({});
  });
  it("lista em bloco escrita à mão continua valendo", () => {
    expect(parseNoteText("---\ntags:\n  - a\n  - b\n---\nx").frontmatter).toEqual({ tags: ["a", "b"] });
  });
});

describe("noteText: chaves fora de [\\w-]", () => {
  it("preserva título, data.criacao e chave com espaço", () => {
    const fm = { "título": "x", "data.criacao": "2026", "com espaço": [1, "a"], normal: true, "a: b": 1 };
    expect(parseNoteText(serializeNote(fm, "c")).frontmatter).toEqual(fm);
  });
});
