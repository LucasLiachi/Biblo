import { describe, expect, it } from "vitest";

import { describeMoveImpact, moveBlocked } from "./moveImpact";

describe("describeMoveImpact", () => {
  it("diz o que muda, o que quebra e o que impede", () => {
    const text = describeMoveImpact(
      {
        backlinks_lost: [{ id: "1", title: "Cita" }],
        unresolved_after: ["sem-destino"],
        attachments_moved: ["foto.png"],
        attachments_shared: ["comum.png"],
        attachments_conflict: ["foto.png"],
        deliveries: 1,
        contract_errors: [{ loc: ["slug"], msg: "Slug fora do padrão" }],
      },
      "second-brain",
    );
    expect(text).toContain('biblioteca "second-brain"');
    expect(text).toContain("1 nota(s) daqui ficam com o link sem destino: Cita.");
    expect(text).toContain("sem-destino");
    expect(text).toContain("Anexos que vão junto: foto.png.");
    expect(text).toMatch(/Impede o move: anexos .*comum\.png/);
    expect(text).toMatch(/Impede o move: .*CONTRATO .*Slug fora do padrão/);
    expect(text).toMatch(/já existem anexos com estes nomes lá \(foto\.png\)/);
    expect(text).toMatch(/entrega do Vegapunk/);
  });

  it("moveBlocked: só bloqueia o que o servidor recusaria", () => {
    const base = { backlinks_lost: [{ id: "1", title: "x" }], unresolved_after: ["y"], attachments_moved: ["z"], attachments_shared: [], attachments_conflict: [], deliveries: 0, contract_errors: [] };
    expect(moveBlocked(base)).toBe(false);
    expect(moveBlocked({ ...base, deliveries: 2 })).toBe(false); // entrega não prende a nota (KB-D14)
    expect(moveBlocked({ ...base, attachments_conflict: ["a"] })).toBe(true);
  });

  it("lista longa é resumida", () => {
    const text = describeMoveImpact(
      {
        backlinks_lost: [],
        unresolved_after: ["a", "b", "c", "d", "e", "f", "g"],
        attachments_moved: [],
        attachments_shared: [],
        attachments_conflict: [],
        deliveries: 0,
        contract_errors: [],
      },
      "x",
    );
    expect(text).toContain("a, b, c, d, e e mais 2");
  });
});
