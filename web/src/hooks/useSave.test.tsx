import { act, cleanup, renderHook } from "./useSave.testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS, type MockApi } from "../api/v1";
import { AUTOSAVE_DELAY_MS, AUTOSAVE_STORAGE_KEY, useSave, type UseSaveResult } from "./useSave";

const ID = FIXTURE_IDS.transformers; // 6 revisões: a última é autosave, a última não-autosave é a v5 (restauracao)

let mock: MockApi;

/** Deixa as promessas do mock (sem rede, sem atraso) e os efeitos do React assentarem. */
async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function patches() {
  return mock.calls.filter((c) => c.method === "PATCH");
}

function saveTypes() {
  return patches().map((c) => (c.body as { save: { type: string } }).save.type);
}

async function setup(opts: { fetch?: typeof fetch } = {}) {
  const api = createApiV1({ fetch: opts.fetch ?? mock.fetch, sessionUrl: null });
  const hook = renderHook(({ id }: { id: string | null }) => useSave(id, { api }), { initialProps: { id: ID as string | null } });
  await flush();
  return { api, hook, current: () => hook.result.current as UseSaveResult };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  mock = createMockApi();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useSave: carregar", () => {
  it("carrega a nota pela API e começa salvo, com autosave ligado por padrão", async () => {
    const { current } = await setup();
    expect(current().note?.id).toBe(ID);
    expect(current().body).toBe(mock.db.notes.find((n) => n.id === ID)!.body);
    expect(current().status).toBe("salvo");
    expect(current().autosave).toBe(true);
    expect(current().dirty).toBe(false);
  });
});

describe("useSave: autosave (CA3)", () => {
  it("grava revisão autosave depois de 5 s de inatividade, com If-Match da revisão atual", async () => {
    const { current } = await setup();
    const rev = current().note!.current_revision;
    act(() => current().setBody("novo corpo"));
    expect(current().status).toBe("alterado");
    expect(current().dirty).toBe(true);

    await advance(AUTOSAVE_DELAY_MS - 1);
    expect(patches()).toHaveLength(0);
    await advance(1);

    expect(saveTypes()).toEqual(["autosave"]);
    expect(patches()[0].headers.get("If-Match")).toBe(`"${rev}"`);
    expect(patches()[0].body).toMatchObject({ body: "novo corpo" });
    expect(current().status).toBe("autosalvo");
    expect(current().dirty).toBe(false);
    expect(current().note!.current_revision).toBe(rev + 1);
  });

  it("reinicia a contagem a cada edição (inatividade, não intervalo fixo)", async () => {
    const { current } = await setup();
    act(() => current().setBody("a"));
    await advance(3000);
    act(() => current().setBody("ab"));
    await advance(3000);
    expect(patches()).toHaveLength(0);
    await advance(2000);
    expect(saveTypes()).toEqual(["autosave"]);
    expect(patches()[0].body).toMatchObject({ body: "ab" });
  });

  it("desligado não grava sozinho e a preferência fica no localStorage", async () => {
    const { current } = await setup();
    act(() => current().setAutosave(false));
    expect(localStorage.getItem(AUTOSAVE_STORAGE_KEY)).toBe("off");
    act(() => current().setBody("sem autosave"));
    await advance(AUTOSAVE_DELAY_MS * 3);
    expect(patches()).toHaveLength(0);
    expect(current().status).toBe("alterado");

    act(() => current().setAutosave(true));
    expect(localStorage.getItem(AUTOSAVE_STORAGE_KEY)).toBe("on");
    await advance(AUTOSAVE_DELAY_MS);
    expect(saveTypes()).toEqual(["autosave"]);
  });

  it("lê a preferência salva ao montar", async () => {
    localStorage.setItem(AUTOSAVE_STORAGE_KEY, "off");
    const { current } = await setup();
    expect(current().autosave).toBe(false);
  });

  it("edição durante a gravação fica pendente e agenda outro autosave", async () => {
    let release: () => void = () => {};
    const held: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH") await new Promise<void>((r) => (release = r));
      return mock.fetch(input, init);
    };
    const { current } = await setup({ fetch: held });
    act(() => current().setBody("um"));
    await advance(AUTOSAVE_DELAY_MS);
    expect(current().status).toBe("salvando");
    act(() => current().setBody("um dois"));
    release();
    await flush();
    expect(current().status).toBe("alterado");
    expect(current().dirty).toBe(true);
    await advance(AUTOSAVE_DELAY_MS);
    release();
    await flush();
    expect(saveTypes()).toEqual(["autosave", "autosave"]);
    expect(patches()[1].body).toMatchObject({ body: "um dois" });
    expect(current().status).toBe("autosalvo");
  });
});

describe("useSave: Salvar e Salvar versão (CA3)", () => {
  it("Salvar grava revisão manual e cancela o autosave pendente", async () => {
    const { current } = await setup();
    act(() => current().setBody("manual"));
    let outcome: unknown;
    await act(async () => {
      outcome = await current().save();
    });
    expect(outcome).toMatchObject({ outcome: "salvo" });
    expect(current().status).toBe("salvo");
    await advance(AUTOSAVE_DELAY_MS * 2);
    expect(saveTypes()).toEqual(["manual"]);
  });

  it("Salvar sem mudanças depois de um autosave promove o estado a manual; sem nada, não grava", async () => {
    const { current } = await setup();
    await act(async () => {
      expect(await current().save()).toMatchObject({ outcome: "ignorado" });
    });
    expect(patches()).toHaveLength(0);
    act(() => current().setBody("x"));
    await advance(AUTOSAVE_DELAY_MS);
    await act(async () => {
      await current().save();
    });
    expect(saveTypes()).toEqual(["autosave", "manual"]);
    expect(current().status).toBe("salvo");
  });

  it("Salvar versão exige rótulo e grava revisão nomeada com rótulo e mensagem", async () => {
    const { current } = await setup();
    act(() => current().setBody("versão"));
    await expect(current().saveVersion("   ")).rejects.toThrow(/rótulo/i);
    expect(patches()).toHaveLength(0);
    await act(async () => {
      await current().saveVersion("Revisão do capítulo", "fechei o encoder");
    });
    expect(saveTypes()).toEqual(["nomeada"]);
    expect(patches()[0].body).toMatchObject({ save: { type: "nomeada", label: "Revisão do capítulo", message: "fechei o encoder" } });
    expect(current().status).toBe("salvo");
    const last = mock.db.revisions.filter((r) => r.note_id === ID).sort((a, b) => b.number - a.number)[0];
    expect(last).toMatchObject({ type: "nomeada", label: "Revisão do capítulo" });
  });
});

describe("useSave: Descartar alterações (CA3)", () => {
  it("restaura a última revisão não-autosave quando há autosave depois dela", async () => {
    const { current } = await setup();
    const revs = mock.db.revisions.filter((r) => r.note_id === ID).sort((a, b) => b.number - a.number);
    const target = revs.find((r) => r.type !== "autosave")!;
    const rev = current().note!.current_revision;
    const version = current().contentVersion;
    act(() => current().setBody("rascunho que vou jogar fora"));
    await act(async () => {
      await current().discard();
    });
    const restore = mock.calls.find((c) => c.method === "POST" && c.path.includes("/restore/"));
    expect(restore?.path).toBe(`/notes/${ID}/restore/${target.id}`);
    expect(restore?.headers.get("If-Match")).toBe(`"${rev}"`);
    expect(patches()).toHaveLength(0);
    expect(current().body).toBe(target.body);
    expect(current().status).toBe("salvo");
    expect(current().dirty).toBe(false);
    expect(current().contentVersion).toBe(version + 1);
    await advance(AUTOSAVE_DELAY_MS * 2);
    expect(patches()).toHaveLength(0);
  });

  it("sem autosave depois da última revisão não-autosave, só descarta o rascunho local", async () => {
    const { current } = await setup();
    await act(async () => {
      await current().save(); // ignorado: nada pendente
    });
    act(() => current().setBody("x"));
    await act(async () => {
      await current().save();
    });
    const saved = current().body;
    act(() => current().setBody("y"));
    await act(async () => {
      await current().discard();
    });
    expect(mock.calls.some((c) => c.path.includes("/restore/"))).toBe(false);
    expect(current().body).toBe(saved);
    expect(current().status).toBe("salvo");
  });
});

describe("useSave: conflito 409 (CA3)", () => {
  async function conflicted() {
    const ctx = await setup();
    const rev = ctx.current().note!.current_revision;
    // outra aba grava antes
    await ctx.api.notes.update(ID, { body: "versão do servidor" }, rev, { type: "manual" });
    act(() => ctx.current().setBody("minha versão"));
    await advance(AUTOSAVE_DELAY_MS);
    return { ...ctx, rev };
  }

  it("abre o conflito com a revisão atual e pausa o autosave", async () => {
    const { current, rev } = await conflicted();
    expect(current().status).toBe("conflito");
    expect(current().conflict?.current?.number).toBe(rev + 1);
    expect(current().conflict?.current?.body).toBe("versão do servidor");
    expect(current().body).toBe("minha versão");
    const before = patches().length;
    act(() => current().setBody("minha versão 2"));
    await advance(AUTOSAVE_DELAY_MS * 2);
    expect(patches()).toHaveLength(before);
    expect(current().status).toBe("conflito");
  });

  it("recarregar a do servidor troca o conteúdo e fecha o conflito", async () => {
    const { current } = await conflicted();
    const version = current().contentVersion;
    await act(async () => {
      await current().resolveConflict("servidor");
    });
    expect(current().conflict).toBeNull();
    expect(current().body).toBe("versão do servidor");
    expect(current().status).toBe("salvo");
    expect(current().contentVersion).toBe(version + 1);
  });

  it("manter a minha salva por cima com a If-Match nova", async () => {
    const { current, rev } = await conflicted();
    await act(async () => {
      await current().resolveConflict("minha");
    });
    const last = patches().at(-1)!;
    expect(last.headers.get("If-Match")).toBe(`"${rev + 1}"`);
    expect(last.body).toMatchObject({ body: "minha versão", save: { type: "manual" } });
    expect(current().conflict).toBeNull();
    expect(current().status).toBe("salvo");
    expect(mock.db.notes.find((n) => n.id === ID)!.body).toBe("minha versão");
  });

  it("um conflito em Salvar versão mantém o rótulo ao salvar por cima", async () => {
    const ctx = await setup();
    const rev = ctx.current().note!.current_revision;
    await ctx.api.notes.update(ID, { body: "outro" }, rev, { type: "manual" });
    act(() => ctx.current().setBody("minha"));
    await act(async () => {
      expect(await ctx.current().saveVersion("v-final")).toMatchObject({ outcome: "conflito" });
    });
    await act(async () => {
      await ctx.current().resolveConflict("minha");
    });
    expect(patches().at(-1)!.body).toMatchObject({ save: { type: "nomeada", label: "v-final" } });
  });
});

describe("useSave: erro", () => {
  it("falha que não é conflito vai para erro e mantém o rascunho", async () => {
    const { current } = await setup();
    mock.failNext({ method: "PATCH", status: 500, detail: "banco fora" });
    act(() => current().setBody("não perca"));
    await act(async () => {
      expect(await current().save()).toMatchObject({ outcome: "erro" });
    });
    expect(current().status).toBe("erro");
    expect(current().error).toBeTruthy();
    expect(current().dirty).toBe(true);
    expect(current().body).toBe("não perca");
    await act(async () => {
      await current().save();
    });
    expect(current().status).toBe("salvo");
  });

  it("trocar de nota descarta resultados atrasados da anterior", async () => {
    const { current, hook } = await setup();
    hook.rerender({ id: FIXTURE_IDS.attention });
    expect(current().status).toBe("carregando");
    await flush();
    expect(current().note?.id).toBe(FIXTURE_IDS.attention);
    expect(current().status).toBe("salvo");
  });
});
