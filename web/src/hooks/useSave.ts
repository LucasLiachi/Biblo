/**
 * Salvamento de uma nota pela API v1 (spec `FEAT_BIBLO_CONHECIMENTO_NO_BANCO` § 3.3, CA3 da spec do editor).
 *
 * - Autosave (liga/desliga no localStorage, padrão ligado): 5 s sem editar → revisão `autosave`.
 * - `save()` (Ctrl+S) → `manual`; `saveVersion(rótulo, mensagem?)` → `nomeada`.
 * - `discard()` volta para a última revisão não-autosave (`revisions.restore` se houve autosave depois dela).
 * - Toda escrita leva `If-Match` com a `current_revision` conhecida; 409 abre `conflict` e pausa o autosave
 *   até `resolveConflict("servidor" | "minha")`.
 *
 * As gravações são serializadas (uma de cada vez): a seguinte usa a revisão devolvida pela anterior.
 * O editor lê `body` e chama `setBody`; quando o conteúdo é trocado por fora (descartar, recarregar),
 * `contentVersion` incrementa para o editor recarregar o documento.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { ConflictErrorV1, lastNonAutosave, type ApiV1, type Id, type Note, type NotePatch, type NoteRevision, type SaveOption } from "../api/v1";

export const AUTOSAVE_DELAY_MS = 5000;
export const AUTOSAVE_STORAGE_KEY = "biblo.autosave";

export type SaveStatus = "carregando" | "salvo" | "autosalvo" | "alterado" | "salvando" | "conflito" | "erro";

export interface SaveConflict {
  /** Revisão atual no servidor (do corpo do 409); `null` se a API não mandou. */
  current: NoteRevision | null;
  /** A gravação que deu conflito; "manter a minha" repete com o mesmo tipo (autosave vira manual: foi escolha humana). */
  attempted: SaveOption;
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
  /** Grava agora o que estiver pendente como autosave (ex.: antes de trocar de nota). */
  flush: () => Promise<SaveOutcome>;
  reload: () => Promise<void>;
  resolveConflict: (choice: "servidor" | "minha") => Promise<SaveOutcome>;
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

export function useSave(noteId: Id | null, options: UseSaveOptions): UseSaveResult {
  const { api, delayMs = AUTOSAVE_DELAY_MS } = options;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;

  const [note, setNote] = useState<Note | null>(null);
  const [pending, setPending] = useState<NotePatch | null>(null);
  const [status, setStatus] = useState<SaveStatus>("carregando");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<SaveConflict | null>(null);
  const [contentVersion, setContentVersion] = useState(0);
  const [autosave, setAutosaveState] = useState(() => readAutosavePreference(storage));

  // Refs: os callbacks (timer, cadeia de gravações) leem sempre o valor mais recente.
  const noteRef = useRef<Note | null>(null);
  const pendingRef = useRef<NotePatch | null>(null);
  const editSeq = useRef(0);
  const conflictRef = useRef<SaveConflict | null>(null);
  const autosaveRef = useRef(autosave);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const generation = useRef(0);
  const lastSaveType = useRef<string | null>(null);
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

  /** Enfileira uma operação: uma gravação de cada vez, sempre sobre a revisão mais recente. */
  const enqueue = useCallback(<T,>(op: () => Promise<T>): Promise<T> => {
    const p = chain.current.then(op);
    chain.current = p.catch(() => undefined);
    return p;
  }, []);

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
      onSavedRef.current?.(updated);
      return { outcome: "salvo", note: updated };
    } catch (e) {
      if (gen !== generation.current) return { outcome: "ignorado" };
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
      void enqueue(() => perform({ type: "autosave" }, gen));
    }, delayMs);
  }, [delayMs, enqueue, perform]);
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;

  // Carregar a nota (e invalidar resultados atrasados da anterior).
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
    if (!noteId) {
      setStatus("carregando");
      return;
    }
    setStatus("carregando");
    apiRef.current.notes.get(noteId).then(
      (n) => {
        if (gen !== generation.current) return;
        applyNote(n);
        setStatus("salvo");
        setContentVersion((v) => v + 1);
      },
      (e) => {
        if (gen !== generation.current) return;
        setError(messageOf(e));
        setStatus("erro");
      },
    );
    return () => {
      clearTimer();
    };
  }, [noteId]);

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
      return enqueue(() => perform(message ? { type: "manual", message } : { type: "manual" }, gen));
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
      return enqueue(() => perform(m ? { type: "nomeada", label: l, message: m } : { type: "nomeada", label: l }, gen));
    },
    [enqueue, perform],
  );

  const flush = useCallback(() => {
    const gen = generation.current;
    clearTimer();
    return enqueue(() => perform({ type: "autosave" }, gen));
  }, [enqueue, perform]);

  const reloadNow = useCallback(async (gen: number) => {
    const n = noteRef.current;
    if (!n) return;
    setStatus("salvando");
    try {
      const fresh = await apiRef.current.notes.get(n.id);
      if (gen !== generation.current) return;
      clearTimer();
      applyNote(fresh);
      clearPending();
      editSeq.current++;
      openConflict(null);
      lastSaveType.current = null;
      setError(null);
      setStatus("salvo");
      setContentVersion((v) => v + 1);
    } catch (e) {
      if (gen !== generation.current) return;
      setError(messageOf(e));
      setStatus(conflictRef.current ? "conflito" : "erro");
    }
  }, []);

  const reload = useCallback(() => {
    const gen = generation.current;
    return enqueue(() => reloadNow(gen));
  }, [enqueue, reloadNow]);

  const discard = useCallback(() => {
    const gen = generation.current;
    clearTimer();
    return enqueue(async (): Promise<SaveOutcome> => {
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
          if (gen !== generation.current) return { outcome: "ignorado" };
          applyNote(result);
          lastSaveType.current = "restauracao";
          onSavedRef.current?.(result);
        }
        clearPending();
        editSeq.current++;
        setStatus("salvo");
        setContentVersion((v) => v + 1);
        return { outcome: "salvo", note: result };
      } catch (e) {
        if (gen !== generation.current) return { outcome: "ignorado" };
        if (e instanceof ConflictErrorV1) {
          openConflict({ current: e.current, attempted: { type: "manual" } });
          setStatus("conflito");
          return { outcome: "conflito" };
        }
        const message = messageOf(e);
        setError(message);
        setStatus("erro");
        return { outcome: "erro", message };
      }
    });
  }, [enqueue]);

  const resolveConflict = useCallback(
    (choice: "servidor" | "minha") => {
      const gen = generation.current;
      return enqueue(async (): Promise<SaveOutcome> => {
        const c = conflictRef.current;
        const n = noteRef.current;
        if (!c || !n || gen !== generation.current) return { outcome: "ignorado" };
        if (choice === "servidor") {
          await reloadNow(gen);
          return noteRef.current ? { outcome: "salvo", note: noteRef.current } : { outcome: "ignorado" };
        }
        // "Manter a minha": a If-Match passa a ser a revisão atual que o modal mostrou.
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
        if (!pendingRef.current) pendingRef.current = { body: n.body };
        noteRef.current = { ...n, current_revision: revision };
        openConflict(null);
        const again: SaveOption = c.attempted.type === "autosave" ? { type: "manual" } : c.attempted;
        return perform(again, gen);
      });
    },
    [enqueue, perform, reloadNow],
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
  };
}
