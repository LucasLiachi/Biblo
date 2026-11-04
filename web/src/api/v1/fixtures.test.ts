import { describe, expect, it } from "vitest";

import { createFixtures, FIXTURE_IDS, TAXONOMY } from "./fixtures";
import { REVISION_TYPES } from "./types";

describe("fixtures", () => {
  it("são deterministas (duas chamadas dão o mesmo resultado e são cópias)", () => {
    const a = createFixtures();
    const b = createFixtures();
    expect(a).toEqual(b);
    a.notes[0].body = "mudou";
    expect(createFixtures().notes[0].body).not.toBe("mudou");
  });

  it("taxonomia tem as 11 áreas do CONTRATO § 7", () => {
    expect(TAXONOMY.areas.map((a) => a.code)).toEqual([
      "TEC", "ADM", "HUM", "EXA", "SAU", "SOC", "BIO", "LLA", "IDI", "ENG", "AGR",
    ]);
    const sub = Object.fromEntries(TAXONOMY.areas.map((a) => [a.code, a.subareas.map((s) => s.code)]));
    expect(sub.TEC).toEqual(["IA", "DEV", "SEG", "INF", "DADOS", "FRR"]);
    expect(sub.IDI).toEqual(["EN", "ES", "JP"]);
    expect(sub.AGR).toEqual(["AGRO", "VET"]);
  });

  it("duas bibliotecas, só a second-brain valida o CONTRATO", () => {
    const f = createFixtures();
    expect(f.libraries.map((l) => [l.slug, l.validate_contract])).toEqual([
      ["second-brain", true],
      ["rascunhos", false],
    ]);
  });

  it("notas da second-brain ficam em knowledge/<AREA>/<SUBAREA> coerente com área e subárea", () => {
    const f = createFixtures();
    const sb = f.notes.filter((n) => n.library_id === FIXTURE_IDS.secondBrain);
    expect(sb.length).toBeGreaterThanOrEqual(12);
    for (const n of sb) {
      const [root, area, subarea] = n.folder_path.split("/");
      expect(root).toBe("knowledge");
      expect(area.split("_")[0]).toBe(n.area);
      expect(subarea.split("_")[0]).toBe(n.subarea);
      const folder = f.folders.find((x) => x.id === n.folder_id);
      expect(folder?.path).toBe(n.folder_path);
    }
  });

  it("tem revisões de todos os tipos, e a atual de cada nota bate com o corpo", () => {
    const f = createFixtures();
    expect(new Set(f.revisions.map((r) => r.type))).toEqual(new Set(REVISION_TYPES));
    for (const n of f.notes) {
      const revs = f.revisions.filter((r) => r.note_id === n.id).sort((x, y) => x.number - y.number);
      expect(revs.map((r) => r.number)).toEqual(revs.map((_, i) => i + 1));
      expect(revs.at(-1)!.number).toBe(n.current_revision);
      expect(revs.at(-1)!.body).toBe(n.body);
    }
  });

  it("tem um link quebrado, anexos, entregas do Vegapunk e clientes", () => {
    const f = createFixtures();
    expect(f.notes.some((n) => n.body.includes(`[[${FIXTURE_IDS.brokenTarget}]]`))).toBe(true);
    expect(f.attachments.length).toBeGreaterThanOrEqual(3);
    expect(f.deliveries.map((d) => d.type).sort()).toEqual(["criar", "revisar"]);
    for (const d of f.deliveries) {
      const rev = f.revisions.find((r) => r.id === d.revision_id)!;
      expect(rev.type).toBe("entrega");
      expect(rev.author).toBe("vegapunk");
    }
    expect(f.clients.map((c) => c.name)).toEqual(["vegapunk", "athena", "antigo"]);
  });
});
