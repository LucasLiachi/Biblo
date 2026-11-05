import { describe, expect, it } from "vitest";

import { createFixtures, FIXTURE_IDS, TAXONOMY } from "./fixtures";
import { REVISION_TYPES, type Note } from "./types";
import { parseWikilinks } from "./wiki";

/** Resolução de wikilink como a API faz: slug ou título, só na mesma biblioteca. */
function resolveIn(notes: Note[], from: Note, target: string): Note | undefined {
  const k = target.toLowerCase();
  const pool = notes.filter((n) => n.library_id === from.library_id && n.status === "ativa");
  return pool.find((n) => n.slug.toLowerCase() === k) ?? pool.find((n) => n.title.toLowerCase() === k);
}

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

const ID = FIXTURE_IDS;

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

  describe("propriedades usadas pelo ED-T10 (saúde do conhecimento)", () => {
    const f = createFixtures();
    const byId = (id: string) => f.notes.find((n) => n.id === id)!;
    const edges = f.notes.flatMap((n) =>
      parseWikilinks(n.body)
        .map((l) => resolveIn(f.notes, n, l.target))
        .filter((t): t is Note => !!t && t.id !== n.id)
        .map((t) => [n.id, t.id] as const),
    );

    it("a órfã não tem links de entrada nem de saída", () => {
      expect(edges.filter(([a, b]) => a === ID.orphan || b === ID.orphan)).toEqual([]);
    });

    it("a armadilha: [[Epistemologia]] em rascunhos não desorfana a nota da second-brain", () => {
      const ideas = byId(ID.ideas);
      expect(ideas.library_id).not.toBe(byId(ID.orphan).library_id);
      expect(parseWikilinks(ideas.body).map((l) => l.target)).toContain(byId(ID.orphan).title);
      expect(resolveIn(f.notes, ideas, byId(ID.orphan).title)).toBeUndefined();
    });

    it("longNote passa de 800 palavras (CONTRATO § 4) e as demais da second-brain não", () => {
      expect(words(byId(ID.longNote).body)).toBeGreaterThan(800);
      const others = f.notes.filter((n) => n.library_id === ID.secondBrain && n.id !== ID.longNote);
      expect(others.every((n) => words(n.body) <= 800)).toBe(true);
    });

    it("leadership não tem fontes; as demais da second-brain têm", () => {
      expect(byId(ID.leadership).frontmatter.fontes).toEqual([]);
      const others = f.notes.filter((n) => n.library_id === ID.secondBrain && n.id !== ID.leadership);
      expect(others.every((n) => (n.frontmatter.fontes as unknown[]).length > 0)).toBe(true);
    });

    it("ragDuplicate existe, na mesma subárea e com as mesmas tags do RAG", () => {
      const dup = byId(ID.ragDuplicate);
      const rag = byId(ID.rag);
      expect(dup).toBeDefined();
      expect([dup.area, dup.subarea]).toEqual([rag.area, rag.subarea]);
      expect(dup.tags).toEqual(rag.tags);
      expect(dup.id).not.toBe(rag.id);
    });

    it("um link quebrado na second-brain e uma nota fora da taxonomia em rascunhos", () => {
      const broken = f.notes.flatMap((n) => parseWikilinks(n.body).filter((l) => !resolveIn(f.notes, n, l.target)).map((l) => [n.id, l.target]));
      expect(broken).toContainEqual([ID.transformers, ID.brokenTarget]);
      const out = byId(ID.outOfTaxonomy);
      const area = TAXONOMY.areas.find((a) => a.code === out.area);
      expect(area?.subareas.some((s) => s.code === out.subarea)).toBe(false);
    });
  });
});
