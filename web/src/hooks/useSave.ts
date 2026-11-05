/**
 * Salvamento de uma nota pela API v1 (spec `FEAT_BIBLO_CONHECIMENTO_NO_BANCO` § 3.3, CA3 da spec do editor).
 *
 * - Autosave (liga/desliga no localStorage, padrão ligado): 5 s sem editar → revisão `autosave`.
 * - `save()` (Ctrl+S) → `manual`; `saveVersion(rótulo, mensagem?)` → `nomeada`.
 * - `discard()` volta para a última revisão não-autosave (`revisions.restore` se houve autosave depois dela).
 * - Toda escrita leva `If-Match` com a `current_revision` conhecida; 409 abre `conflict` e pausa o autosave
 *   até `resolveConflict("servidor" | "minha")` (ou `"descartar"`, quando o 409 veio do Descartar).
 * - Trocar de nota ou desmontar **grava o rascunho pendente** na nota anterior (revisão `autosave`), com a
 *   revisão mais recente que a fila conhece. Decisão do planner (revisão do ED-T02): esse flush, e o `flush()`
 *   público, gravam **mesmo com o autosave desligado**, porque perder o rascunho é pior que uma revisão a mais.
 *   Um 409 (ou erro) nesse flush não é engolido: vai para `pendingConflicts`, para a interface mostrar. Esses
 *   registros ficam num store do módulo (não no estado do componente): sobrevivem à desmontagem e a próxima
 *   montagem os lê.
 * - Um 409 que chega atrasado (depois do prazo) contra uma gravação nossa já coberta por outra é ignorado.
 * - `beforeunload` avisa enquanto houver rascunho não gravado ou gravação em andamento.
 *
 * As operações são serializadas (uma de cada vez): a seguinte usa a revisão devolvida pela anterior.
 * Cada uma tem prazo (`SAVE_TIMEOUT_MS`, 30 s): se estourar, a fila segue e o estado vira `erro`.
 * O editor lê `body` e chama `setBody`; quando o conteúdo é trocado por fora (descartar, recarregar),
 * `contentVersion` incrementa para o editor recarregar o documento.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { ConflictErrorV1, lastNonAutosave, type ApiV1, type Id, type Note, type NotePatch, type NoteRevision, type SaveOption } from "../api/v1";

export const AUTOSAVE_DELAY_MS = 5000;
export const AUTOSAVE_STORAGE_KEY = "biblo.autosave";
export const SAVE_TIMEOUT_MS = 30_000;
const TIMEOUT_MESSAGE = "A gravação não respondeu em 30 s. As alterações continuam no editor.";

export type SaveStatus = "carregando" | "salvo" | "autosalvo" | "alterado" | "salvando" | "conflito" | "erro";

export interface SaveConflict {
  /** Revisão atual no servidor (do corpo do 409); `null` se a API não mandou. */
  current: NoteRevision | null;
  /**
   * A ação que deu conflito. "Manter a minha" repete a gravação com o mesmo tipo (autosave vira manual: foi escolha
   * humana). Se era `descartar`, "manter a minha" não existe: só recarregar ou descartar de novo.
   */
  attempted: SaveOption | { type: "descartar" };
}

/** Rascunho de uma nota que ficou para trás (troca de nota/desmontagem) sem conseguir gravar. */
export interface PendingConflict {
  note_id: Id;
  title: string;
  kind: "conflito" | "erro";
  /** O que não foi gravado. */
  patch: NotePatch;
  /** Revisão atual no servidor, quando o 409 mandou. */
  current: NoteRevision | null;
  message: string | null;
}

export type SaveOutcome =
  | { outcome: "salvo"; note: Note }
  | { outcome: "conflito" }
  | { outcome: "erro"; message: string }
  /** Nada a gravar (ou conflito aberto, ou nota ainda não carregada). */
  | { outcome: "ignorado" };

export interface UseSaveOptions {
  api: ApiV1;
  /** Inatividade antes do autosave (padrão 5 s). */
  delayMs?: number;
  /** Onde guardar a preferência de autosave (padrão `localStorage`; `null` desliga a persistência). */
  storage?: Storage | null;
  /** Chamado depois de cada gravação bem-sucedida (nota devolvida pela API). */
  onSaved?: (note: Note) => void;
  /** Prazo de cada operação da fila (padrão 30 s). */
  timeoutMs?: number;
}

export interface UseSaveResult {
  note: Note | null;
  /** Corpo que o editor deve mostrar (rascunho pendente ou o do servidor). */
  body: string;
  /** Alterações ainda não gravadas. */
  pending: NotePatch | null;
  dirty: boolean;
  status: SaveStatus;
  error: string | null;
  conflict: SaveConflict | null;
  /** Incrementa quando o conteúdo foi trocado por fora do editor. */
  contentVersion: number;
  autosave: boolean;
  setAutosave: (enabled: boolean) => void;
  setBody: (body: string) => void;
  /** Mudança em outros campos da nota (título, área, frontmatter…); vai junto na próxima gravação. */
  change: (patch: NotePatch) => void;
  save: (message?: string) => Promise<SaveOutcome>;
  saveVersion: (label: string, message?: string) => Promise<SaveOutcome>;
  discard: () => Promise<SaveOutcome>;
  /** Grava agora o que estiver pendente como autosave, mesmo com o autosave desligado. */
  flush: () => Promise<SaveOutcome>;
  reload: () => Promise<SaveOutcome>;
  resolveConflict: (choice: "servidor" | "minha" | "descartar") => Promise<SaveOutcome>;
  /** Rascunhos de notas anteriores que não gravaram (409 ou erro no flush da troca de nota). */
  pendingConflicts: PendingConflict[];
  dismissPendingConflict: (noteId: Id) => void;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readAutosavePreference(storage: Storage | null): boolean {
  try {
    return storage?.getItem(AUTOSAVE_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : "Não foi possível salvar.";
}

// --- Rascunhos não gravados: store do módulo (sobrevive à desmontagem do componente) ---------------------
let pendingStore: PendingConflict[] = [];
/** Geração da sessão: sobe ao sair. Um `useSave` montado numa geração antiga não registra mais pendências. */
let sessionEpoch = 0;
const pendingListeners = new Set<() => void>();
const emitPending = () => pendingListeners.forEach((l) => l());

function recordPendingConflict(c: PendingConflict, epoch: number) {
  if (epoch !== sessionEpoch) return; // flush tardio de uma sessão que já saiu
  pendingStore = [...pendingStore.filter((x) => x.note_id !== c.note_id), c];
  emitPending();
}

function removePendingConflict(noteId: Id) {
  if (!pendingStore.some((x) => x.note_id === noteId)) return;
  pendingStore = pendingStore.filter((x) => x.note_id !== noteId);
  emitPending();
}

/** Esvazia a lista de rascunhos não gravados (testes; ou ao sair da sessão). */
export function clearPendingConflicts() {
  sessionEpoch++;
  pendingStore = [];
  emitPending();
}

const subscribePending = (listener: () => void) => {
  pendingListeners.add(listener);
  return () => pendingListeners.delete(listener);
};
const readPending = () => pendingStore;

export function useSave(noteId: Id | null, options: UseSaveOptions): UseSaveResult {
  const { api, delayMs = AUTOSAVE_DELAY_MS, timeoutMs = SAVE_TIMEOUT_MS } = options;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;

  const [note, setNote] = useState<Note | null>(null);
  const [pending, setPending] = useState<NotePatch | null>(null);
  const [status, setStatus] = useState<SaveStatus>("carregando");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<SaveConflict | null>(null);
  const [contentVersion, setContentVersion] = useState(0);
  const [autosave, setAutosaveState] = useState(() => readAutosavePreference(storage));
  const pendingConflicts = useSyncExternalStore(subscribePending, readPending, readPending);

  // Refs: os callbacks (timer, fila de gravações) leem sempre o valor mais recente.
  const noteRef = useRef<Note | null>(null);
  const pendingRef = useRef<NotePatch | null>(null);
  const editSeq = useRef(0);
  const conflictRef = useRef<SaveConflict | null>(null);
  const autosaveRef = useRef(autosave);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const inFlight = useRef(0);
  const generation = useRef(0);
  const lastSaveType = useRef<string | null>(null);
  /** Por nota, independente da geração: a última revisão que a API devolveu e a última edição já gravada. */
  const latestRev = useRef(new Map<Id, number>());
  const savedSeq = useRef(new Map<Id, number>());
  const apiRef = useRef(api);
  apiRef.current = api;
  const onSavedRef = useRef(options.onSaved);
  onSavedRef.current = options.onSaved;

  const clearTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };

  const applyNote = (n: Note) => {
    noteRef.current = n;
    setNote(n);
  };

  const clearPending = () => {
    pendingRef.current = null;
    setPending(null);
  };

  const openConflict = (c: SaveConflict | null) => {
    conflictRef.current = c;
    setConflict(c);
  };

  const recordSaved = (n: Note, seq: number) => {
    latestRev.current.set(n.id, Math.max(latestRev.current.get(n.id) ?? 0, n.current_revision));
    savedSeq.current.set(n.id, Math.max(savedSeq.current.get(n.id) ?? -1, seq));
  };

  const mountEpoch = useRef(sessionEpoch).current;
  const addPendingConflict = (c: PendingConflict) => recordPendingConflict(c, mountEpoch);
  const dismissPendingConflict = useCallback((id: Id) => removePendingConflict(id), []);
  /** A gravação `seq` desta nota já foi coberta por outra que deu certo. */
  const covered = (id: Id, seq: number) => (savedSeq.current.get(id) ?? -1) >= seq;
  /**
   * 409 contra a nossa própria gravação: o conteúdo já foi coberto **e** a revisão atual do servidor é a última que
   * nós gravamos (ex.: pedido que estourou o prazo e chegou depois de outro). Se outra aba gravou, a revisão atual
   * é outra e o 409 é real, mesmo sem edição nova (promover autosave a manual, "Salvar versão" sem editar).
   */
  const ownConflict = (e: unknown, id: Id, seq: number) =>
    e instanceof ConflictErrorV1 &&
    covered(id, seq) &&
    e.current !== null &&
    e.current.number === latestRev.current.get(id);
  /** Depois de ignorar um resultado, tira o estado de "salvando" se nada mais está na fila. */
  const settleStatus = () => {
    if (inFlight.current > 0 || conflictRef.current) return;
    setStatus(pendingRef.current ? "alterado" : lastSaveType.current === "autosave" ? "autosalvo" : "salvo");
  };

  /** Erro de prazo na nota da geração `gen` (se ainda for a atual). */
  const timeoutFor = (gen: number) => () => {
    if (gen !== generation.current) return;
    setError(TIMEOUT_MESSAGE);
    setStatus(conflictRef.current ? "conflito" : "erro");
  };

  /**
   * Enfileira uma operação: uma de cada vez, sempre sobre a revisão mais recente. Se não terminar em
   * `timeoutMs`, a fila segue (`onTimeout` marca o erro); um resultado atrasado ainda é aplicado quando chegar.
   */
  const enqueue = useCallback(
    (op: () => Promise<SaveOutcome>, onTimeout: () => void): Promise<SaveOutcome> => {
      inFlight.current++;
      const run = () =>
        new Promise<SaveOutcome>((resolve) => {
          const t = setTimeout(() => {
            onTimeout();
            resolve({ outcome: "erro", message: TIMEOUT_MESSAGE });
          }, timeoutMs);
          op().then(
            (r) => {
              clearTimeout(t);
              resolve(r);
            },
            (e) => {
              clearTimeout(t);
              resolve({ outcome: "erro", message: messageOf(e) });
            },
          );
        });
      const p = chain.current.then(run).finally(() => {
        inFlight.current--;
      });
      chain.current = p.catch(() => undefined);
      return p;
    },
    [timeoutMs],
  );

  const perform = useCallback(async (save: SaveOption, gen: number): Promise<SaveOutcome> => {
    const n = noteRef.current;
    if (!n || gen !== generation.current || conflictRef.current) return { outcome: "ignorado" };
    const patch = pendingRef.current;
    if (!patch) {
      // Nada pendente: autosave não grava; Salvar só grava se o último estado foi um autosave (promove a manual).
      if (save.type === "autosave") return { outcome: "ignorado" };
      if (save.type === "manual" && lastSaveType.current !== "autosave") return { outcome: "ignorado" };
    }
    clearTimer();
    const seq = editSeq.current;
    setStatus("salvando");
    setError(null);
    try {
      const updated = await apiRef.current.notes.update(n.id, patch ?? { body: n.body }, n.current_revision, save);
      recordSaved(updated, seq); // mesmo se a nota já foi trocada: o flush da troca usa isto
      onSavedRef.current?.(updated);
      if (gen !== generation.current) return { outcome: "ignorado" };
      applyNote(updated);
      lastSaveType.current = save.type;
      if (editSeq.current === seq) {
        clearPending();
        setStatus(save.type === "autosave" ? "autosalvo" : "salvo");
      } else {
        setStatus("alterado");
        scheduleRef.current();
      }
      return { outcome: "salvo", note: updated };
    } catch (e) {
      if (gen !== generation.current) return { outcome: "ignorado" };
      if (ownConflict(e, n.id, seq)) {
        settleStatus();
        return { outcome: "ignorado" };
      }
      if (e instanceof ConflictErrorV1) {
        clearTimer();
        openConflict({ current: e.current, attempted: save });
        setStatus("conflito");
        return { outcome: "conflito" };
      }
      const message = messageOf(e);
      setError(message);
      setStatus("erro");
      return { outcome: "erro", message };
    }
  }, []);

  const schedule = useCallback(() => {
    clearTimer();
    if (!autosaveRef.current || conflictRef.current || !pendingRef.current) return;
    const gen = generation.current;
    timer.current = setTimeout(() => {
      timer.current = null;
      void enqueue(() => perform({ type: "autosave" }, gen), timeoutFor(gen));
    }, delayMs);
  }, [delayMs, enqueue, perform]);
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;

  /** Grava o rascunho de uma nota que saiu da tela (troca de nota ou desmontagem). Nunca engole um 409. */
  const flushDetached = (n: Note, patch: NotePatch, seq: number) => {
    const record = (kind: PendingConflict["kind"], current: NoteRevision | null, message: string | null) =>
      addPendingConflict({ note_id: n.id, title: n.title, kind, patch, current, message });
    void enqueue(
      async (): Promise<SaveOutcome> => {
        if (covered(n.id, seq)) return { outcome: "ignorado" }; // a gravação em andamento já cobriu
        const revision = Math.max(latestRev.current.get(n.id) ?? 0, n.current_revision);
        try {
          const updated = await apiRef.current.notes.update(n.id, patch, revision, { type: "autosave" });
          recordSaved(updated, seq);
          removePendingConflict(n.id); // um registro de prazo estourado deste flush deixa de valer
          onSavedRef.current?.(updated);
          return { outcome: "salvo", note: updated };
        } catch (e) {
          if (ownConflict(e, n.id, seq)) return { outcome: "ignorado" };
          if (e instanceof ConflictErrorV1) {
            record("conflito", e.current, e.message || null);
            return { outcome: "conflito" };
          }
          const message = messageOf(e);
          record("erro", null, message);
          return { outcome: "erro", message };
        }
      },
      () => record("erro", null, TIMEOUT_MESSAGE),
    );
  };

  // Carregar a nota (e invalidar resultados atrasados da anterior). A carga entra na fila: se a nota anterior
  // ainda está gravando (ou é a mesma, reaberta), lê depois da gravação.
  useEffect(() => {
    const gen = ++generation.current;
    clearTimer();
    noteRef.current = null;
    pendingRef.current = null;
    conflictRef.current = null;
    lastSaveType.current = null;
    setNote(null);
    setPending(null);
    setConflict(null);
    setError(null);
    setStatus("carregando");
    if (noteId) {
      void enqueue(async (): Promise<SaveOutcome> => {
        try {
          const n = await apiRef.current.notes.get(noteId);
          if (gen !== generation.current) return { outcome: "ignorado" };
          applyNote(n);
          setStatus("salvo");
          setContentVersion((v) => v + 1);
          return { outcome: "salvo", note: n };
        } catch (e) {
          if (gen !== generation.current) return { outcome: "ignorado" };
          const message = messageOf(e);
          setError(message);
          setStatus("erro");
          return { outcome: "erro", message };
        }
      }, timeoutFor(gen));
    }
    return () => {
      clearTimer();
      const n = noteRef.current;
      const patch = pendingRef.current;
      const c = conflictRef.current;
      if (!n || !patch) return;
      if (c) {
        // Conflito aberto: não grava por cima; o rascunho fica registrado (a não ser que a intenção fosse descartá-lo).
        if (c.attempted.type !== "descartar")
          addPendingConflict({ note_id: n.id, title: n.title, kind: "conflito", patch, current: c.current, message: null });
        return;
      }
      flushDetached(n, patch, editSeq.current);
    };
  }, [noteId]);

  // Aviso ao fechar/recarregar a página com rascunho não gravado.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      // Os rascunhos do store (pendingConflicts) vivem só na memória desta aba: fechar a perde.
      if (!pendingRef.current && inFlight.current === 0 && pendingStore.length === 0) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const change = useCallback(
    (patch: NotePatch) => {
      if (!noteRef.current) return;
      pendingRef.current = { ...(pendingRef.current ?? {}), ...patch };
      editSeq.current++;
      setPending(pendingRef.current);
      if (conflictRef.current) return; // continua em conflito até a escolha
      setStatus("alterado");
      schedule();
    },
    [schedule],
  );

  const setBody = useCallback((body: string) => change({ body }), [change]);

  const setAutosave = useCallback(
    (enabled: boolean) => {
      autosaveRef.current = enabled;
      setAutosaveState(enabled);
      try {
        storage?.setItem(AUTOSAVE_STORAGE_KEY, enabled ? "on" : "off");
      } catch {
        /* sem storage: vale só nesta sessão */
      }
      if (enabled) schedule();
      else clearTimer();
    },
    [schedule, storage],
  );

  const save = useCallback(
    (message?: string) => {
      const gen = generation.current;
      clearTimer();
      return enqueue(() => perform(message ? { type: "manual", message } : { type: "manual" }, gen), timeoutFor(gen));
    },
    [enqueue, perform],
  );

  const saveVersion = useCallback(
    async (label: string, message?: string) => {
      const l = label.trim();
      if (!l) throw new Error("Informe um rótulo para a versão.");
      const m = message?.trim();
      const gen = generation.current;
      clearTimer();
      return enqueue(() => perform(m ? { type: "nomeada", label: l, message: m } : { type: "nomeada", label: l }, gen), timeoutFor(gen));
    },
    [enqueue, perform],
  );

  const flush = useCallback(() => {
    const gen = generation.current;
    clearTimer();
    return enqueue(() => perform({ type: "autosave" }, gen), timeoutFor(gen));
  }, [enqueue, perform]);

  /** Lê a nota do servidor e troca o conteúdo (descarta o rascunho e fecha o conflito). */
  const reloadNow = useCallback(async (gen: number): Promise<SaveOutcome> => {
    const n = noteRef.current;
    if (!n) return { outcome: "ignorado" };
    setStatus("salvando");
    try {
      const fresh = await apiRef.current.notes.get(n.id);
      if (gen !== generation.current) return { outcome: "ignorado" };
      clearTimer();
      applyNote(fresh);
      clearPending();
      editSeq.current++;
      openConflict(null);
      lastSaveType.current = null;
      setError(null);
      setStatus("salvo");
      setContentVersion((v) => v + 1);
      return { outcome: "salvo", note: fresh };
    } catch (e) {
      if (gen !== generation.current) return { outcome: "ignorado" };
      const message = messageOf(e);
      setError(message);
      setStatus(conflictRef.current ? "conflito" : "erro");
      return { outcome: "erro", message };
    }
  }, []);

  const reload = useCallback(() => {
    const gen = generation.current;
    return enqueue(() => reloadNow(gen), timeoutFor(gen));
  }, [enqueue, reloadNow]);

  /** Volta para a última revisão não-autosave (restaura se houve autosave depois dela). */
  const discardNow = useCallback(async (gen: number): Promise<SaveOutcome> => {
    const n = noteRef.current;
    if (!n || gen !== generation.current || conflictRef.current) return { outcome: "ignorado" };
    setStatus("salvando");
    setError(null);
    try {
      const revisions = await apiRef.current.revisions.list(n.id);
      if (gen !== generation.current) return { outcome: "ignorado" };
      const target = lastNonAutosave(revisions);
      let result = n;
      if (target && target.number !== n.current_revision) {
        result = await apiRef.current.revisions.restore(n.id, target.id, n.current_revision);
        recordSaved(result, editSeq.current);
        onSavedRef.current?.(result);
        if (gen !== generation.current) return { outcome: "ignorado" };
        applyNote(result);
        lastSaveType.current = "restauracao";
      }
      clearPending();
      editSeq.current++;
      setStatus("salvo");
      setContentVersion((v) => v + 1);
      return { outcome: "salvo", note: result };
    } catch (e) {
      if (gen !== generation.current) return { outcome: "ignorado" };
      if (e instanceof ConflictErrorV1) {
        openConflict({ current: e.current, attempted: { type: "descartar" } });
        setStatus("conflito");
        return { outcome: "conflito" };
      }
      const message = messageOf(e);
      setError(message);
      setStatus("erro");
      return { outcome: "erro", message };
    }
  }, []);

  const discard = useCallback(() => {
    const gen = generation.current;
    clearTimer();
    return enqueue(() => discardNow(gen), timeoutFor(gen));
  }, [enqueue, discardNow]);

  const resolveConflict = useCallback(
    (choice: "servidor" | "minha" | "descartar") => {
      const gen = generation.current;
      return enqueue(async (): Promise<SaveOutcome> => {
        const c = conflictRef.current;
        const n = noteRef.current;
        if (!c || !n || gen !== generation.current) return { outcome: "ignorado" };
        if (choice === "servidor") return reloadNow(gen);
        const wasDiscard = c.attempted.type === "descartar";
        if (choice === "descartar") {
          if (!wasDiscard) return { outcome: "ignorado" };
          // Descartar de novo sobre a nota atual do servidor (corpo e revisão novos).
          try {
            const fresh = await apiRef.current.notes.get(n.id);
            if (gen !== generation.current) return { outcome: "ignorado" };
            applyNote(fresh);
          } catch (e) {
            const message = messageOf(e);
            setError(message);
            return { outcome: "erro", message };
          }
          openConflict(null);
          return discardNow(gen);
        }
        // "Manter a minha": não existe quando a ação era descartar (gravaria o que se queria jogar fora).
        if (wasDiscard) return { outcome: "ignorado" };
        let revision = c.current?.number ?? null;
        if (revision === null) {
          try {
            revision = (await apiRef.current.notes.get(n.id)).current_revision;
          } catch (e) {
            const message = messageOf(e);
            setError(message);
            return { outcome: "erro", message };
          }
        }
        // A If-Match passa a ser a revisão atual que o modal mostrou.
        if (!pendingRef.current) pendingRef.current = { body: n.body };
        noteRef.current = { ...n, current_revision: revision };
        openConflict(null);
        const attempted = c.attempted as SaveOption;
        return perform(attempted.type === "autosave" ? { type: "manual" } : attempted, gen);
      }, timeoutFor(gen));
    },
    [enqueue, perform, reloadNow, discardNow],
  );

  return {
    note,
    body: pending?.body ?? note?.body ?? "",
    pending,
    dirty: pending !== null,
    status,
    error,
    conflict,
    contentVersion,
    autosave,
    setAutosave,
    setBody,
    change,
    save,
    saveVersion,
    discard,
    flush,
    reload,
    resolveConflict,
    pendingConflicts,
    dismissPendingConflict,
  };
}
