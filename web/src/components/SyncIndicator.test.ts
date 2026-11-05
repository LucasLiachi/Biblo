import { describe, expect, it } from "vitest";

import { describeSaveStatus, describeSync } from "./SyncIndicator";

const ok = { status: "idle", db_connected: true, total_documents: 3, chunks_without_embedding: 0 } as const;

describe("describeSync", () => {
  it("só diz sincronizado quando disco e índice estão em dia", () => {
    expect(describeSync(ok, "saved").text).toBe("Sincronizado · 3 docs");
  });

  it("prioriza conflito e gravação pendente sobre o índice", () => {
    expect(describeSync(ok, "conflict").tone).toBe("error");
    expect(describeSync(ok, "dirty").text).toContain("Salvando");
  });

  it("deixa claro quando o índice está offline ou sem embeddings", () => {
    expect(describeSync({ status: "offline", db_connected: false }, null).text).toBe("Índice offline");
    expect(describeSync({ ...ok, chunks_without_embedding: 5 }, "saved").text).toContain("só texto");
  });
});

describe("describeSaveStatus (ED-T02, CA3)", () => {
  it("dá um texto e um tom para cada estado do salvamento", () => {
    expect(describeSaveStatus("salvo", true)).toMatchObject({ tone: "", text: "Salvo" });
    expect(describeSaveStatus("autosalvo", true)).toMatchObject({ tone: "", text: "Autosalvo" });
    expect(describeSaveStatus("alterado", true)).toMatchObject({ tone: "syncing", text: "Alterado" });
    expect(describeSaveStatus("alterado", true).title).toMatch(/5 s/);
    expect(describeSaveStatus("alterado", false).title).toMatch(/Ctrl\+S/);
    expect(describeSaveStatus("salvando", true)).toMatchObject({ tone: "syncing", text: "Salvando…" });
    expect(describeSaveStatus("conflito", true)).toMatchObject({ tone: "error", text: "Conflito de versões" });
    expect(describeSaveStatus("erro", true)).toMatchObject({ tone: "error", text: "Falha ao salvar" });
    expect(describeSaveStatus("carregando", true)).toMatchObject({ tone: "offline" });
  });

  it("o estado da nota (API v1), quando existe, tem prioridade sobre o legado", () => {
    expect(describeSync(ok, "saved", "conflito").text).toBe("Conflito de versões");
    expect(describeSync(ok, "saved", "alterado").text).toBe("Alterado");
    // salvo: o índice volta a mandar (sincronizado só quando a nota também está salva)
    expect(describeSync(ok, null, "salvo").text).toBe("Sincronizado · 3 docs");
  });
});
