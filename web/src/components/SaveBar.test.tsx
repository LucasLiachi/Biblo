import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS, type ApiV1, type MockApi } from "../api/v1";
import { AUTOSAVE_DELAY_MS, AUTOSAVE_STORAGE_KEY, clearPendingConflicts, useSave, type UseSaveResult } from "../hooks/useSave";
import { act, cleanup, click, getByRole, keydown, queryByRole, render, type } from "../hooks/useSave.testkit";
import { SaveBar } from "./SaveBar";

const ID = FIXTURE_IDS.transformers;
let mock: MockApi;
let api: ApiV1;
let setBody: (body: string) => void = () => {};

let lastSave: UseSaveResult | null = null;

function Harness({ shortcut, id = ID, showPending }: { shortcut?: boolean; id?: string; showPending?: boolean }) {
  const save = useSave(id, { api });
  setBody = save.setBody;
  lastSave = save;
  return <SaveBar save={save} shortcut={shortcut} showPending={showPending} />;
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function saveTypes() {
  return mock.calls.filter((c) => c.method === "PATCH").map((c) => (c.body as { save: { type: string } }).save.type);
}

function statusText() {
  return getByRole("status").textContent;
}

async function mount(shortcut?: boolean) {
  render(<Harness shortcut={shortcut} />);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  clearPendingConflicts();
  mock = createMockApi();
  api = createApiV1({ fetch: mock.fetch, sessionUrl: null });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SaveBar: acessibilidade", () => {
  it("expõe os controles por nome, com o atalho anunciado", async () => {
    await mount();
    getByRole("group", "Salvamento da nota");
    const salvar = getByRole("button", "Salvar");
    expect(salvar.getAttribute("aria-keyshortcuts")).toBe("Control+S Meta+S");
    expect(salvar.getAttribute("title")).toMatch(/Ctrl\+S/);
    getByRole("button", "Salvar versão…");
    getByRole("button", "Descartar alterações");
    const toggle = getByRole("switch", "Autosave");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(statusText()).toContain("Salvo");
  });
});

describe("SaveBar: cada opção gera a revisão certa (CA3)", () => {
  it("autosave depois de 5 s, e o indicador passa por alterado → autosalvo", async () => {
    await mount();
    act(() => setBody("editado"));
    expect(statusText()).toContain("Alterado");
    await flush(AUTOSAVE_DELAY_MS);
    expect(saveTypes()).toEqual(["autosave"]);
    expect(statusText()).toContain("Autosalvo");
  });

  it("o interruptor desliga o autosave e grava a preferência", async () => {
    await mount();
    click(getByRole("switch", "Autosave"));
    expect(getByRole("switch", "Autosave").getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem(AUTOSAVE_STORAGE_KEY)).toBe("off");
    act(() => setBody("editado"));
    await flush(AUTOSAVE_DELAY_MS * 2);
    expect(saveTypes()).toEqual([]);
  });

  it("botão Salvar e Ctrl+S gravam revisão manual", async () => {
    await mount();
    act(() => setBody("um"));
    click(getByRole("button", "Salvar"));
    await flush();
    act(() => setBody("dois"));
    keydown(window, { code: "KeyS", key: "s", ctrlKey: true });
    await flush();
    expect(saveTypes()).toEqual(["manual", "manual"]);
    expect(statusText()).toContain("Salvo");
  });

  it("sem shortcut, Ctrl+S fica para quem integra (ED-T11)", async () => {
    await mount(false);
    act(() => setBody("um"));
    keydown(window, { code: "KeyS", ctrlKey: true });
    await flush();
    expect(saveTypes()).toEqual([]);
  });

  it("Salvar versão: diálogo com foco no rótulo, rótulo obrigatório, revisão nomeada e foco de volta", async () => {
    await mount();
    act(() => setBody("versão"));
    const opener = getByRole("button", "Salvar versão…");
    opener.focus();
    click(opener);
    const dialog = getByRole("dialog", "Salvar versão");
    const label = getByRole("textbox", /Rótulo/, dialog);
    expect(document.activeElement).toBe(label);
    expect(label.getAttribute("aria-required")).toBe("true");

    click(getByRole("button", "Salvar versão", dialog));
    await flush();
    expect(getByRole("alert", undefined, dialog).textContent).toMatch(/rótulo/i);
    expect(saveTypes()).toEqual([]);

    type(label, "Capítulo 1");
    type(getByRole("textbox", /Mensagem/, dialog), "primeira leitura");
    click(getByRole("button", "Salvar versão", dialog));
    await flush();
    expect(saveTypes()).toEqual(["nomeada"]);
    expect(mock.calls.at(-1)!.body).toMatchObject({ save: { type: "nomeada", label: "Capítulo 1", message: "primeira leitura" } });
    expect(queryByRole("dialog", "Salvar versão")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("Enter repetido enquanto grava não cria versões nomeadas duplicadas", async () => {
    await mount();
    act(() => setBody("versão"));
    click(getByRole("button", "Salvar versão…"));
    const dialog = getByRole("dialog", "Salvar versão");
    const label = getByRole("textbox", /Rótulo/, dialog);
    type(label, "uma só");
    keydown(label, { key: "Enter" });
    keydown(label, { key: "Enter" });
    await flush();
    expect(saveTypes()).toEqual(["nomeada"]);
  });

  it("Descartar alterações pede confirmação e restaura a última revisão não-autosave", async () => {
    await mount();
    act(() => setBody("jogar fora"));
    click(getByRole("button", "Descartar alterações"));
    const dialog = getByRole("dialog", "Descartar alterações?");
    click(getByRole("button", "Descartar", dialog));
    await flush();
    const restore = mock.calls.find((c) => c.method === "POST" && c.path.includes("/restore/"));
    expect(restore).toBeTruthy();
    expect(saveTypes()).toEqual([]);
    expect(statusText()).toContain("Salvo");
  });
});

describe("SaveBar: 409 no Descartar (revisão do ED-T02)", () => {
  it("o modal oferece recarregar ou descartar de novo, nunca manter a minha", async () => {
    await mount();
    const rev = mock.db.notes.find((n) => n.id === ID)!.current_revision;
    await act(async () => {
      await api.notes.update(ID, { body: "do servidor" }, rev, { type: "manual" });
    });
    act(() => setBody("lixo"));
    click(getByRole("button", "Descartar alterações"));
    click(getByRole("button", "Descartar", getByRole("dialog", "Descartar alterações?")));
    await flush();
    const dialog = getByRole("dialog", "Conflito de versões");
    expect(queryByRole("button", "Manter a minha e salvar por cima", dialog)).toBeNull();
    getByRole("button", "Recarregar a versão do servidor", dialog);
    click(getByRole("button", "Descartar de novo", dialog));
    await flush();
    expect(queryByRole("dialog", "Conflito de versões")).toBeNull();
    expect(mock.calls.some((c) => c.method === "PATCH" && JSON.stringify(c.body).includes("lixo"))).toBe(false);
    expect(statusText()).toContain("Salvo");
  });
});

describe("SaveBar: 409 abre o ConflictModal (CA3)", () => {
  async function conflicted() {
    await mount();
    const rev = mock.db.notes.find((n) => n.id === ID)!.current_revision;
    await act(async () => {
      await api.notes.update(ID, { body: "do servidor" }, rev, { type: "manual" });
    });
    act(() => setBody("minha"));
    click(getByRole("button", "Salvar"));
    await flush();
    return rev;
  }

  it("mostra o modal com a revisão atual e o indicador de conflito", async () => {
    const rev = await conflicted();
    const dialog = getByRole("dialog", "Conflito de versões");
    expect(dialog.textContent).toContain(`v${rev + 1}`);
    expect(statusText()).toContain("Conflito");
  });

  it("manter a minha salva por cima; recarregar volta para a do servidor", async () => {
    const rev = await conflicted();
    click(getByRole("button", "Manter a minha e salvar por cima"));
    await flush();
    expect(mock.calls.at(-1)!.headers.get("If-Match")).toBe(`"${rev + 1}"`);
    expect(queryByRole("dialog", "Conflito de versões")).toBeNull();
    expect(statusText()).toContain("Salvo");
  });

  it("decidir depois fecha o modal, mantém o conflito e deixa reabrir", async () => {
    await conflicted();
    click(getByRole("button", "Decidir depois"));
    expect(queryByRole("dialog", "Conflito de versões")).toBeNull();
    expect(statusText()).toContain("Conflito");
    click(getByRole("button", "Resolver conflito"));
    click(getByRole("button", "Recarregar a versão do servidor"));
    await flush();
    expect(queryByRole("dialog", "Conflito de versões")).toBeNull();
    expect(statusText()).toContain("Salvo");
    expect(mock.db.notes.find((n) => n.id === ID)!.body).toBe("do servidor");
  });
});

describe("SaveBar: rascunhos não gravados (pendingConflicts)", () => {
  it("lista o rascunho que deu 409 ao trocar de nota, mostra a diferença e dispensa", async () => {
    const view = render(<Harness />);
    await flush();
    expect(queryByRole("region", "Rascunhos não gravados")).toBeNull();
    const old = mock.db.notes.find((n) => n.id === ID)!;
    await act(async () => {
      await api.notes.update(ID, { body: "do servidor" }, old.current_revision, { type: "manual" });
    });
    act(() => setBody("meu rascunho"));
    view.rerender(<Harness id={FIXTURE_IDS.attention} />);
    await flush();

    const region = getByRole("region", "Rascunhos não gravados");
    expect(region.hasAttribute("role")).toBe(false);
    expect(region.hasAttribute("aria-label")).toBe(false);
    const heading = document.getElementById(region.getAttribute("aria-labelledby")!)!;
    expect(heading.tagName).toBe("H3");
    expect(region.closest("[aria-live]")).toBeNull(); // a lista fica fora da região viva
    expect(region.closest(".save-bar")).toBeNull(); // logo depois da linha flex, não dentro
    const live = [...document.querySelectorAll("[aria-live]")].find((el) => /rascunho/.test(el.textContent ?? ""))!;
    expect(live.textContent).toBe("1 rascunho não gravado");
    expect(region.textContent).toContain(old.title);
    expect(region.querySelector("figure")).toBeNull();
    const toggle = getByRole("button", /^Ver diferença/, region);
    click(toggle);
    const controlled = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    const figure = controlled.querySelector("figure")!;
    expect(figure.querySelector("figcaption")?.textContent).toMatch(/Diferenças/);
    expect([...figure.querySelectorAll("ins")].map((x) => x.textContent)).toContain("meu rascunho");
    expect([...figure.querySelectorAll("del")].map((x) => x.textContent)).toContain("do servidor");
    click(getByRole("button", /^Dispensar/, region));
    expect(queryByRole("region", "Rascunhos não gravados")).toBeNull();
  });
});

describe("SaveBar: recuperar rascunho (ED-T11)", () => {
  async function leaveWithConflictingDraft() {
    const view = render(<Harness />);
    await flush();
    const old = mock.db.notes.find((n) => n.id === ID)!;
    await act(async () => {
      await api.notes.update(ID, { body: "do servidor" }, old.current_revision, { type: "manual" });
    });
    act(() => setBody("meu rascunho"));
    view.rerender(<Harness id={FIXTURE_IDS.attention} />);
    await flush();
    return view;
  }

  it("não oferece Recuperar enquanto a nota do rascunho não está aberta", async () => {
    await leaveWithConflictingDraft();
    const region = getByRole("region", "Rascunhos não gravados");
    expect(queryByRole("button", /^Recuperar rascunho/, region)).toBeNull();
  });

  it("ao reabrir a nota, Recuperar rascunho devolve o texto ao editor (alterado) e dispensa o registro", async () => {
    const view = await leaveWithConflictingDraft();
    view.rerender(<Harness id={ID} />);
    await flush();
    const region = getByRole("region", "Rascunhos não gravados");
    click(getByRole("button", /^Recuperar rascunho/, region));
    await flush();
    expect(lastSave!.body).toBe("meu rascunho");
    expect(lastSave!.dirty).toBe(true);
    expect(queryByRole("region", "Rascunhos não gravados")).toBeNull();
  });

  it("com a nota alterada depois de reabrir, Recuperar pede confirmação antes de sobrescrever", async () => {
    const view = await leaveWithConflictingDraft();
    view.rerender(<Harness id={ID} />);
    await flush();
    act(() => setBody("digitei depois de reabrir"));
    const region = getByRole("region", "Rascunhos não gravados");
    expect(region.textContent).toMatch(/grava por cima da versão atual do servidor/);
    click(getByRole("button", /^Recuperar rascunho/, region));
    await flush();
    const dialog = getByRole("dialog", /Recuperar rascunho/);
    expect(dialog.textContent).toMatch(/digitou depois de reabrir/);
    expect(lastSave!.body).toBe("digitei depois de reabrir");
    click(getByRole("button", "Cancelar", dialog));
    await flush();
    expect(lastSave!.body).toBe("digitei depois de reabrir");
    expect(queryByRole("region", "Rascunhos não gravados")).not.toBeNull();
    click(getByRole("button", /^Recuperar rascunho/, getByRole("region", "Rascunhos não gravados")));
    await flush();
    click(getByRole("button", "Recuperar", getByRole("dialog", /Recuperar rascunho/)));
    await flush();
    expect(lastSave!.body).toBe("meu rascunho");
    expect(queryByRole("region", "Rascunhos não gravados")).toBeNull();
  });

  it("showPending={false} esconde a lista (a segunda SaveBar da divisão)", async () => {
    const view = await leaveWithConflictingDraft();
    view.rerender(<Harness id={FIXTURE_IDS.attention} showPending={false} />);
    await flush();
    expect(queryByRole("region", "Rascunhos não gravados")).toBeNull();
  });
});
