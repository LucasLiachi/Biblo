import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildContractNoteTemplate, TemplatesPicker } from "./TemplatesPicker";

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
});
