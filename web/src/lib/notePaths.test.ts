import { describe, expect, it } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../api/v1";
import { findNoteByPath, pathOfNote } from "./notePaths";

describe("notePaths: ligação entre o caminho de arquivo e a nota do banco", () => {
  const setup = () => {
    const mock = createMockApi();
    return { mock, api: createApiV1({ fetch: mock.fetch, sessionUrl: null }) };
  };

  it("pathOfNote monta biblioteca/pasta/slug.md e findNoteByPath volta para a mesma nota", async () => {
    const { api } = setup();
    const note = await api.notes.get(FIXTURE_IDS.transformers);
    const lib = await api.libraries.get(note.library_id);
    const path = pathOfNote(note, lib);
    expect(path).toBe(`${lib.slug}/${note.folder_path}/${note.slug}.md`);
    expect((await findNoteByPath(api, path))?.id).toBe(note.id);
  });

  it("aceita o nome de exibição da biblioteca no primeiro segmento", async () => {
    const { api } = setup();
    const note = await api.notes.get(FIXTURE_IDS.transformers);
    const lib = await api.libraries.get(note.library_id);
    const path = `${lib.name}/${note.folder_path}/${note.slug}.md`;
    expect((await findNoteByPath(api, path))?.id).toBe(note.id);
  });

  it("devolve null para caminho sem nota, biblioteca desconhecida ou resposta fora do contrato", async () => {
    const { api } = setup();
    expect(await findNoteByPath(api, "second-brain/nao-existe.md")).toBeNull();
    expect(await findNoteByPath(api, "biblioteca-fantasma/x.md")).toBeNull();
    const broken = { libraries: { list: async () => ({}) } } as unknown as Parameters<typeof findNoteByPath>[0];
    expect(await findNoteByPath(broken, "a/b.md")).toBeNull();
  });
});
