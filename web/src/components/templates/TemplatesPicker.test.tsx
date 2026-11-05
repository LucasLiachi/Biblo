import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildContractNoteTemplate, buildContractSlug, TemplatesPicker } from "./TemplatesPicker";

afterEach(() => {
  cleanup();
});

describe("TemplatesPicker (ED-T06 — § 3.1 Modelos)", () => {
  it("gera o modelo do CONTRATO § 6 com cabeçalho, seções e frontmatter válidos", () => {
    const tpl = buildContractNoteTemplate({
      title: "Redes Neurais",
      area: "TEC",
      subarea: "IA",
      tipo: "permanente",
      tags: ["ia", "redes"],
      fontes: ["https://example.org/rn"],
    });

    expect(tpl.frontmatter).toMatchObject({
      tipo: "permanente",
      tags: ["ia", "redes"],
      fontes: ["https://example.org/rn"],
    });
    expect(tpl.body).toContain("> **Título:** Redes Neurais");
    expect(tpl.body).toContain("> **Grande Área:** TEC");
    expect(tpl.body).toContain("> **Subárea:** IA");
    expect(tpl.body).toContain("## 🧠 [[Redes Neurais]]");
  });

  it("permite escolher e inserir um modelo de nota", () => {
    const onInsert = vi.fn();
    render(<TemplatesPicker onInsert={onInsert} defaultArea="TEC" defaultSubarea="IA" />);

    fireEvent.click(screen.getByRole("button", { name: /inserir modelo/i }));
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onInsert.mock.calls[0][0].body).toContain("> **Grande Área:** TEC");
  });

  it("o modelo traz as 4 partes do CONTRATO § 6, na ordem, e a importância escolhida", () => {
    const tpl = buildContractNoteTemplate({ title: "Redes", area: "TEC", subarea: "IA", importance: "SUPPORT" });
    const order = ["## 🧠 [[Redes]]", "## 📊 Resumo Executivo", "## 🔗 Navegação do Conhecimento", "## 📚 Referências"].map((h) =>
      tpl.body.indexOf(h),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const t of ["Teoria", "Aplicações", "Pontos Críticos", "Conexões", "Relacionados", "Dependências", "Expansão", "Original", "Complementares"])
      expect(tpl.body).toContain(t);
    expect(tpl.body).toContain("> **Tipo:** SUPPORT");
    expect(tpl.body).not.toMatch(/Peso em Provas|Nível/);
  });

  it("limita as tags a 5 e o nome do conceito do slug a 60 caracteres", () => {
    const tpl = buildContractNoteTemplate({ tags: ["a", "b", "c", "d", "e", "f", "g"] });
    expect((tpl.frontmatter.tags as string[]).length).toBe(5);
    const slug = buildContractSlug({ title: "x".repeat(100) + " fim", area: "TEC", subarea: "IA", dateIso: "2026-11-04" });
    const concept = slug.split("_")[4];
    expect(concept.length).toBeLessThanOrEqual(60);
    expect(slug.startsWith("2026-11-04_TEC_IA_CORE_")).toBe(true);
    expect(slug.endsWith("_v01")).toBe(true);
  });

  it("o seletor permite escolher a importância", () => {
    const onInsert = vi.fn();
    render(<TemplatesPicker onInsert={onInsert} />);
    fireEvent.change(screen.getByLabelText(/importância/i), { target: { value: "TEMP" } });
    fireEvent.click(screen.getByRole("button", { name: /inserir modelo/i }));
    expect(onInsert.mock.calls[0][0].body).toContain("> **Tipo:** TEMP");
  });
});
