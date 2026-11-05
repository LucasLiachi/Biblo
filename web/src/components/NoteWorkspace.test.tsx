import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../api/v1";
import { fire, patchJsdomForCodeMirror, renderReact } from "../lib/livePreview/testing";
import { NoteWorkspace } from "./NoteWorkspace";

vi.mock("../api/client", () => ({
  api: {
    links: vi.fn(() => new Promise(() => undefined)),
    graphLocal: vi.fn(() => new Promise(() => undefined)),
    uploadAsset: vi.fn(),
    assetUrl: (p: string) => p,
  },
}));
vi.mock("../lib/mermaid", () => ({ renderMermaid: vi.fn(async () => "<svg></svg>") }));

patchJsdomForCodeMirror();
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => localStorage.clear());
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(extra: Record<string, unknown> = {}) {
  const mock = createMockApi();
  const api = createApiV1({ fetch: mock.fetch, sessionUrl: null });
  const props = {
    noteId: FIXTURE_IDS.transformers,
    path: "knowledge/nota.md",
    api,
    entries: [],
    theme: "dark" as const,
    splitMode: "editor-preview" as const,
    onSplitModeChange: vi.fn(),
    onOpenLink: vi.fn(),
    onOpenPath: vi.fn(),
    onCreateFromLink: vi.fn(),
    ...extra,
  };
  const r = await renderReact(<NoteWorkspace {...props} />);
  cleanups.push(r.unmount);
  return { ...r, props };
}

describe("NoteWorkspace: links", () => {
  it("clicar em [[nota#Seção]] na leitura repassa a seção", async () => {
    const { container, props } = await setup();
    await vi.waitFor(() => expect(container.querySelector("article.md-preview a.wikilink[data-section]")).not.toBeNull());
    fire(container.querySelector("article.md-preview a.wikilink[data-section]")!, "click");
    await vi.waitFor(() => expect(props.onOpenLink).toHaveBeenCalledWith(expect.any(String), "Definição"));
  });

  it("link para nota inexistente chama onCreateFromLink com o nome", async () => {
    const { container, props } = await setup();
    await vi.waitFor(() => expect([...container.querySelectorAll("a.wikilink")].some((a) => a.textContent === "nota-inexistente")).toBe(true));
    const broken = [...container.querySelectorAll("a.wikilink")].find((a) => a.textContent === "nota-inexistente")!;
    fire(broken, "click");
    await vi.waitFor(() => expect(props.onCreateFromLink).toHaveBeenCalledWith("nota-inexistente"));
  });

  it("a segunda nota também liga onCreateFromLink e a seção", async () => {
    const { container, props } = await setup({ splitMode: "two-notes", secondNoteId: FIXTURE_IDS.transformers });
    await vi.waitFor(() => expect(container.querySelectorAll(".cm-lp-wikilink.is-unresolved").length).toBeGreaterThan(1));
    const unresolved = container.querySelectorAll(".cm-lp-wikilink.is-unresolved");
    fire(unresolved[unresolved.length - 1], "mousedown");
    await vi.waitFor(() => expect(props.onCreateFromLink).toHaveBeenCalledWith("nota-inexistente"));
  });
});
