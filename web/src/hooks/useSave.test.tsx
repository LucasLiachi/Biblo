import { act, cleanup, renderHook } from "./useSave.testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS, type MockApi } from "../api/v1";
import { AUTOSAVE_DELAY_MS, AUTOSAVE_STORAGE_KEY, clearPendingConflicts, SAVE_TIMEOUT_MS, useSave, type UseSaveResult } from "./useSave";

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
  clearPendingConflicts();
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

describe("useSave: troca de nota e desmontagem não perdem o rascunho (revisão do ED-T02)", () => {
  function patchesTo(id: string) {
    return patches().filter((c) => c.path === `/notes/${id}`);
  }

  it("editar e trocar de nota sem esperar grava o rascunho na nota antiga", async () => {
    const { current, hook } = await setup();
    const rev = current().note!.current_revision;
    act(() => current().setBody("rascunho da antiga"));
    hook.rerender({ id: FIXTURE_IDS.attention });
    await flush();
    expect(patchesTo(ID)).toHaveLength(1);
    expect(patchesTo(ID)[0].headers.get("If-Match")).toBe(`"${rev}"`);
    expect(patchesTo(ID)[0].body).toMatchObject({ body: "rascunho da antiga", save: { type: "autosave" } });
    expect(mock.db.notes.find((n) => n.id === ID)!.body).toBe("rascunho da antiga");
    expect(current().note?.id).toBe(FIXTURE_IDS.attention);
    expect(current().pendingConflicts).toEqual([]);
  });

  it("desmontar também grava o rascunho", async () => {
    const { current, hook } = await setup();
    act(() => current().setBody("antes de fechar"));
    hook.unmount();
    await flush();
    expect(mock.db.notes.find((n) => n.id === ID)!.body).toBe("antes de fechar");
  });

  it("grava mesmo com o autosave desligado (não perder dados)", async () => {
    const { current, hook } = await setup();
    act(() => current().setAutosave(false));
    act(() => current().setBody("sem autosave"));
    hook.rerender({ id: FIXTURE_IDS.attention });
    await flush();
    expect(saveTypes()).toEqual(["autosave"]);
  });

  it("gravação em andamento na troca: o resto vai depois, com a revisão que ela devolveu", async () => {
    let release: () => void = () => {};
    const held: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH") await new Promise<void>((r) => (release = r));
      return mock.fetch(input, init);
    };
    const { current, hook } = await setup({ fetch: held });
    const rev = current().note!.current_revision;
    act(() => current().setBody("um"));
    await advance(AUTOSAVE_DELAY_MS);
    act(() => current().setBody("um dois"));
    hook.rerender({ id: FIXTURE_IDS.attention });
    release();
    await flush();
    release();
    await flush();
    expect(patchesTo(ID).map((c) => c.headers.get("If-Match"))).toEqual([`"${rev}"`, `"${rev + 1}"`]);
    expect(mock.db.notes.find((n) => n.id === ID)!.body).toBe("um dois");
    expect(current().pendingConflicts).toEqual([]);
  });

  it("gravação em andamento que já cobre tudo não é repetida", async () => {
    let release: () => void = () => {};
    const held: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH") await new Promise<void>((r) => (release = r));
      return mock.fetch(input, init);
    };
    const { current, hook } = await setup({ fetch: held });
    act(() => current().setBody("tudo"));
    await advance(AUTOSAVE_DELAY_MS);
    hook.rerender({ id: FIXTURE_IDS.attention });
    release();
    await flush();
    expect(patchesTo(ID)).toHaveLength(1);
  });

  it("409 no flush fica registrado como conflito pendente da nota anterior", async () => {
    const { api, current, hook } = await setup();
    const rev = current().note!.current_revision;
    await api.notes.update(ID, { body: "outra aba" }, rev, { type: "manual" });
    act(() => current().setBody("meu rascunho"));
    hook.rerender({ id: FIXTURE_IDS.attention });
    await flush();
    expect(current().pendingConflicts).toHaveLength(1);
    expect(current().pendingConflicts[0]).toMatchObject({
      note_id: ID,
      kind: "conflito",
      patch: { body: "meu rascunho" },
      current: { number: rev + 1, body: "outra aba" },
    });
    act(() => current().dismissPendingConflict(ID));
    expect(current().pendingConflicts).toEqual([]);
  });

  it("flush tardio que falha depois do logout não reaparece no store (geração da sessão)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH") {
        await gate;
        return new Response(JSON.stringify({ detail: "Sessão inválida." }), { status: 401, headers: { "Content-Type": "application/json" } });
      }
      return mock.fetch(input as string, init);
    };
    const { current, hook } = await setup({ fetch: slow });
    act(() => current().setBody("rascunho secreto"));
    hook.unmount(); // desmontagem: flush em voo
    await flush();
    clearPendingConflicts(); // logout
    release();
    await flush();
    const again = await setup();
    expect(again.current().pendingConflicts).toEqual([]);
  });

  it("conflito já aberto na troca vira pendente, sem gravar por cima", async () => {
    const { api, current, hook } = await setup();
    const rev = current().note!.current_revision;
    await api.notes.update(ID, { body: "outra aba" }, rev, { type: "manual" });
    act(() => current().setBody("minha"));
    await advance(AUTOSAVE_DELAY_MS);
    expect(current().status).toBe("conflito");
    const before = patches().length;
    hook.rerender({ id: FIXTURE_IDS.attention });
    await flush();
    expect(patches()).toHaveLength(before);
    expect(current().pendingConflicts[0]).toMatchObject({ note_id: ID, kind: "conflito", patch: { body: "minha" } });
  });

  it("beforeunload avisa enquanto houver rascunho não salvo", async () => {
    const { current } = await setup();
    const fire = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(fire()).toBe(false);
    act(() => current().setBody("não salvo"));
    expect(fire()).toBe(true);
    await act(async () => {
      await current().save();
    });
    expect(fire()).toBe(false);
  });

  it("beforeunload avisa também quando só restam rascunhos não gravados no store (vivem só na memória)", async () => {
    const first = await setup();
    const rev = first.current().note!.current_revision;
    await first.api.notes.update(ID, { body: "outra aba" }, rev, { type: "manual" });
    act(() => first.current().setBody("rascunho"));
    first.hook.unmount();
    await flush();
    const again = await setup();
    expect(again.current().pendingConflicts).toHaveLength(1);
    expect(again.current().dirty).toBe(false);
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    act(() => again.current().dismissPendingConflict(ID));
    const e2 = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e2);
    expect(e2.defaultPrevented).toBe(false);
  });
});

describe("useSave: conflito no Descartar (revisão do ED-T02)", () => {
  async function discardConflict() {
    const ctx = await setup();
    const rev = ctx.current().note!.current_revision;
    await ctx.api.notes.update(ID, { body: "outra aba" }, rev, { type: "manual" });
    act(() => ctx.current().setBody("lixo que quero descartar"));
    await act(async () => {
      expect(await ctx.current().discard()).toMatchObject({ outcome: "conflito" });
    });
    return ctx;
  }

  it("registra que a ação era descartar", async () => {
    const { current } = await discardConflict();
    expect(current().conflict?.attempted).toEqual({ type: "descartar" });
  });

  it("'manter a minha' não grava o que se queria descartar", async () => {
    const { current } = await discardConflict();
    await act(async () => {
      expect(await current().resolveConflict("minha")).toMatchObject({ outcome: "ignorado" });
    });
    expect(patches().some((c) => JSON.stringify(c.body).includes("lixo"))).toBe(false);
    expect(current().status).toBe("conflito");
  });

  it("'descartar de novo' repete o descarte sobre a revisão nova", async () => {
    const { current } = await discardConflict();
    await act(async () => {
      expect(await current().resolveConflict("descartar")).toMatchObject({ outcome: "salvo" });
    });
    expect(patches().some((c) => JSON.stringify(c.body).includes("lixo"))).toBe(false);
    expect(current().conflict).toBeNull();
    expect(current().body).toBe("outra aba");
    expect(current().dirty).toBe(false);
    expect(current().status).toBe("salvo");
  });
});

describe("useSave: falhas na resolução e fila travada (revisão do ED-T02)", () => {
  it("recarregar a do servidor devolve erro se o GET falhar", async () => {
    const { api, current } = await setup();
    const rev = current().note!.current_revision;
    await api.notes.update(ID, { body: "outra aba" }, rev, { type: "manual" });
    act(() => current().setBody("minha"));
    await advance(AUTOSAVE_DELAY_MS);
    mock.failNext({ method: "GET", path: `/notes/${ID}`, status: 500, detail: "fora" });
    await act(async () => {
      expect(await current().resolveConflict("servidor")).toMatchObject({ outcome: "erro" });
    });
    expect(current().status).toBe("conflito");
    expect(current().error).toBeTruthy();
  });

  it("gravação que não responde em 30 s libera a fila e marca erro", async () => {
    let hang = true;
    const hanging: typeof fetch = (input, init) =>
      init?.method === "PATCH" && hang ? new Promise<Response>(() => {}) : mock.fetch(input, init);
    const { current } = await setup({ fetch: hanging });
    act(() => current().setBody("travada"));
    let first: Promise<unknown> = Promise.resolve();
    act(() => {
      first = current().save();
    });
    await advance(SAVE_TIMEOUT_MS);
    await expect(first).resolves.toMatchObject({ outcome: "erro" });
    expect(current().status).toBe("erro");
    expect(current().dirty).toBe(true);
    hang = false;
    await act(async () => {
      expect(await current().save()).toMatchObject({ outcome: "salvo" });
    });
    expect(current().status).toBe("salvo");
  });
});

describe("useSave: 3ª rodada da revisão do ED-T02", () => {
  it("409 no flush da desmontagem sobrevive e aparece na próxima montagem", async () => {
    const first = await setup();
    const rev = first.current().note!.current_revision;
    await first.api.notes.update(ID, { body: "outra aba" }, rev, { type: "manual" });
    act(() => first.current().setBody("rascunho da desmontagem"));
    first.hook.unmount();
    await flush();
    const again = await setup();
    expect(again.current().pendingConflicts).toHaveLength(1);
    expect(again.current().pendingConflicts[0]).toMatchObject({
      note_id: ID,
      kind: "conflito",
      patch: { body: "rascunho da desmontagem" },
      current: { number: rev + 1 },
    });
    act(() => again.current().dismissPendingConflict(ID));
    expect(again.current().pendingConflicts).toEqual([]);
  });

  it("409 atrasado contra a nossa própria gravação (depois do prazo) não abre conflito falso", async () => {
    let releaseFirst: () => void = () => {};
    let count = 0;
    const lagging: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH" && count++ === 0) await new Promise<void>((r) => (releaseFirst = r));
      return mock.fetch(input, init);
    };
    const { current } = await setup({ fetch: lagging });
    act(() => current().setBody("mesmo texto"));
    let first: Promise<unknown> = Promise.resolve();
    act(() => {
      first = current().save();
    });
    await advance(SAVE_TIMEOUT_MS);
    await expect(first).resolves.toMatchObject({ outcome: "erro" });
    await act(async () => {
      expect(await current().save()).toMatchObject({ outcome: "salvo" });
    });
    releaseFirst(); // chega ao servidor com a If-Match velha → 409 contra a nossa própria gravação
    await flush();
    expect(patches().length).toBe(2);
    expect(current().conflict).toBeNull();
    expect(current().status).toBe("salvo");
  });
});

describe("useSave: 409 real depois de um autosave, sem edição nova (regressão do fix B)", () => {
  async function autosavedThenOtherTab() {
    const ctx = await setup();
    act(() => ctx.current().setBody("autosalvo"));
    await advance(AUTOSAVE_DELAY_MS);
    expect(ctx.current().status).toBe("autosalvo");
    const rev = ctx.current().note!.current_revision;
    await ctx.api.notes.update(ID, { body: "outra aba" }, rev, { type: "manual" });
    return { ...ctx, rev };
  }

  it("Salvar versão sem edição abre o conflito (não é 409 contra nós mesmos)", async () => {
    const { current, rev } = await autosavedThenOtherTab();
    await act(async () => {
      expect(await current().saveVersion("v1")).toMatchObject({ outcome: "conflito" });
    });
    expect(current().status).toBe("conflito");
    expect(current().conflict?.current?.number).toBe(rev + 1);
  });

  it("Salvar (promover o autosave a manual) também abre o conflito", async () => {
    const { current } = await autosavedThenOtherTab();
    await act(async () => {
      expect(await current().save()).toMatchObject({ outcome: "conflito" });
    });
    expect(current().status).toBe("conflito");
  });
});

describe("useSave: prazo estourado em flush desanexado", () => {
  it("registra erro após 30 s e, se o PATCH atrasado enfim grava, o registro sai da lista", async () => {
    let release: () => void = () => {};
    let hang = true;
    const lagging: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH" && hang) {
        hang = false;
        await new Promise<void>((r) => (release = r));
      }
      return mock.fetch(input, init);
    };
    const { current, hook } = await setup({ fetch: lagging });
    act(() => current().setBody("rascunho preso"));
    hook.unmount();
    await advance(SAVE_TIMEOUT_MS);
    const next = await setup({ fetch: lagging });
    expect(next.current().pendingConflicts).toHaveLength(1);
    expect(next.current().pendingConflicts[0]).toMatchObject({ note_id: ID, kind: "erro", patch: { body: "rascunho preso" } });
    release();
    await flush();
    expect(patches()).toHaveLength(1);
    expect(next.current().pendingConflicts).toEqual([]);
  });
});
