/**
 * Barra de salvamento da nota (§ 3.3 da spec do banco, CA3 da spec do editor): autosave liga/desliga,
 * Salvar (Ctrl+S), "Salvar versão" com rótulo, Descartar alterações e o indicador do estado.
 * Recebe o resultado de `useSave(noteId, {api})`; o conflito 409 abre o `NoteConflictModal` daqui mesmo.
 */
import { useEffect, useId, useRef, useState } from "react";

import { useSaveShortcut } from "../hooks/useSaveShortcut";
import type { PendingConflict, UseSaveResult } from "../hooks/useSave";
import { NoteConflictModal, NoteDiff } from "./ConflictModal";
import { ConfirmDialog, DialogFrame } from "./Dialog";
import { SaveStatusIndicator } from "./SyncIndicator";

interface SaveBarProps {
  save: UseSaveResult;
  /** Escuta Ctrl+S na janela (padrão). Desligue se o atalho global (`useKeyboardShortcuts.onSave`) já chama `save.save`. */
  shortcut?: boolean;
  /**
   * Mostra a lista de rascunhos não gravados (padrão). Com duas `SaveBar` (divisão de duas notas) a lista é
   * global, então só uma delas deve mostrá-la.
   */
  showPending?: boolean;
  /** "Recuperar rascunho": padrão é `save.change(item.patch)` (o pai pode reagir, ex.: recarregar o editor). */
  onRecoverDraft?: (item: PendingConflict) => void;
}

function SaveVersionDialog({ save, onClose }: { save: UseSaveResult; onClose: () => void }) {
  const [label, setLabel] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // o estado chega tarde para um segundo Enter no mesmo tique
  const labelRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  const submit = async () => {
    if (busyRef.current) return;
    if (!label.trim()) {
      setError("Informe um rótulo para a versão.");
      labelRef.current?.focus();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await save.saveVersion(label, message);
      if (result.outcome === "erro") setError(result.message);
      else onClose(); // salvo, ou conflito (o modal de conflito assume)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível salvar a versão.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <DialogFrame title="Salvar versão" onClose={onClose}>
      <p id={`${ids}-hint`}>Uma versão nomeada fica no histórico e nunca é compactada.</p>
      <label htmlFor={`${ids}-label`}>Rótulo da versão</label>
      <input
        ref={labelRef}
        id={`${ids}-label`}
        type="text"
        value={label}
        aria-required="true"
        aria-invalid={error ? "true" : undefined}
        aria-describedby={error ? `${ids}-error` : `${ids}-hint`}
        onChange={(e) => {
          setLabel(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <label htmlFor={`${ids}-message`}>Mensagem (opcional)</label>
      <textarea id={`${ids}-message`} rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
      {error && (
        <div id={`${ids}-error`} className="field-error" role="alert">
          {error}
        </div>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Cancelar</button>
        <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={busy}>
          Salvar versão
        </button>
      </div>
    </DialogFrame>
  );
}

function PendingDraft({
  item,
  onDismiss,
  onRecover,
  dirty = false,
}: {
  item: PendingConflict;
  onDismiss: () => void;
  onRecover?: () => void;
  /** A nota aberta tem texto digitado que a recuperação sobrescreveria. */
  dirty?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [confirmRecover, setConfirmRecover] = useState(false);
  const diffId = useId();
  const name = item.title || item.note_id;
  const mine = item.patch.body;
  return (
    <li>
      <strong>{name}</strong>{" "}
      <span>
        {item.kind === "conflito" ? "mudou no servidor; o rascunho não foi gravado" : `não foi gravado (${item.message ?? "erro"})`}
      </span>{" "}
      <button
        type="button"
        className="btn btn-secondary"
        aria-expanded={open}
        aria-controls={diffId}
        aria-label={`Ver diferença: ${name}`}
        onClick={() => setOpen(!open)}
      >
        Ver diferença
      </button>{" "}
      {onRecover && (
        <button
          type="button"
          className="btn btn-primary"
          aria-label={`Recuperar rascunho: ${name}`}
          title="Coloca o rascunho no editor; ao salvar, ele grava por cima da versão atual do servidor"
          onClick={() => (dirty ? setConfirmRecover(true) : onRecover())}
        >
          Recuperar rascunho
        </button>
      )}{" "}
      <button type="button" className="btn btn-secondary" aria-label={`Dispensar: ${name}`} onClick={onDismiss}>
        Dispensar
      </button>
      {onRecover && <small> Recuperar e salvar grava por cima da versão atual do servidor.</small>}
      {confirmRecover && onRecover && (
        <ConfirmDialog
          request={{
            title: `Recuperar rascunho: ${name}?`,
            message:
              "O que você digitou depois de reabrir a nota será substituído pelo rascunho. Ao salvar, o rascunho grava por cima da versão atual do servidor.",
            confirmLabel: "Recuperar",
            danger: true,
            onConfirm: onRecover,
          }}
          onClose={() => setConfirmRecover(false)}
        />
      )}
      <div id={diffId} hidden={!open}>
        {open &&
          (item.current && mine !== undefined ? (
            <NoteDiff server={item.current.body} mine={mine} />
          ) : (
            <figure style={{ margin: 0 }}>
              <figcaption>Seu rascunho (sem a versão do servidor para comparar)</figcaption>
              <pre>{mine ?? JSON.stringify(item.patch, null, 2)}</pre>
            </figure>
          ))}
      </div>
    </li>
  );
}

/**
 * Rascunhos de notas que saíram da tela sem gravar (409 ou erro no flush da troca/desmontagem).
 * A região viva só anuncia o resumo; a lista e o diff ficam fora dela.
 */
function PendingDrafts({ save, onRecoverDraft }: { save: UseSaveResult; onRecoverDraft?: (item: PendingConflict) => void }) {
  const headingId = useId();
  const count = save.pendingConflicts.length;
  return (
    <>
      <div aria-live="polite" className="visually-hidden">
        {count === 0 ? "" : count === 1 ? "1 rascunho não gravado" : `${count} rascunhos não gravados`}
      </div>
      {count > 0 && (
        <section aria-labelledby={headingId} className="save-bar-pending">
          <h3 id={headingId}>Rascunhos não gravados</h3>
          <ul>
            {save.pendingConflicts.map((item) => (
              <PendingDraft
                key={item.note_id}
                item={item}
                dirty={save.note?.id === item.note_id && save.dirty}
                onDismiss={() => save.dismissPendingConflict(item.note_id)}
                // só a nota aberta, fora de conflito, pode receber o rascunho de volta
                onRecover={
                  save.note?.id === item.note_id && save.status !== "conflito"
                    ? () => {
                        if (onRecoverDraft) onRecoverDraft(item);
                        else save.change(item.patch);
                        save.dismissPendingConflict(item.note_id);
                      }
                    : undefined
                }
              />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function SaveBar({ save, shortcut = true, showPending = true, onRecoverDraft }: SaveBarProps) {
  const [versionOpen, setVersionOpen] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);

  // Cada conflito novo abre o modal; "Decidir depois" fecha e o botão "Resolver conflito" reabre.
  useEffect(() => setConflictOpen(save.conflict !== null), [save.conflict]);

  useSaveShortcut(() => void save.save(), shortcut);

  const loading = save.status === "carregando" || !save.note;
  const inConflict = save.status === "conflito";
  const canDiscard = !loading && !inConflict && (save.dirty || save.status === "autosalvo" || save.status === "erro");

  return (
    <>
    <div className="save-bar" role="group" aria-label="Salvamento da nota" style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
      <SaveStatusIndicator status={save.status} autosave={save.autosave} />
      <button
        type="button"
        role="switch"
        aria-checked={save.autosave}
        aria-label="Autosave"
        className="btn btn-secondary"
        title={save.autosave ? "Autosave ligado: grava 5 s depois da última edição" : "Autosave desligado"}
        onClick={() => save.setAutosave(!save.autosave)}
      >
        Autosave: {save.autosave ? "ligado" : "desligado"}
      </button>
      <button
        type="button"
        className="btn btn-primary"
        aria-keyshortcuts="Control+S Meta+S"
        title="Salvar (Ctrl+S)"
        disabled={loading || inConflict}
        onClick={() => void save.save()}
      >
        Salvar
      </button>
      <button
        type="button"
        className="btn btn-secondary"
        disabled={loading || inConflict}
        onClick={() => setVersionOpen(true)}
      >
        Salvar versão…
      </button>
      <button type="button" className="btn btn-secondary" disabled={!canDiscard} onClick={() => setConfirmDiscard(true)}>
        Descartar alterações
      </button>
      {inConflict && !conflictOpen && (
        <button type="button" className="btn btn-danger" onClick={() => setConflictOpen(true)}>
          Resolver conflito
        </button>
      )}
      {save.status === "erro" && save.error && (
        <span className="field-error" role="alert">
          {save.error}
        </span>
      )}

      {versionOpen && <SaveVersionDialog save={save} onClose={() => setVersionOpen(false)} />}
      {confirmDiscard && (
        <ConfirmDialog
          request={{
            title: "Descartar alterações?",
            message: "A nota volta para a última revisão salva (manual, nomeada ou restaurada). Os autosaves depois dela continuam no histórico.",
            confirmLabel: "Descartar",
            danger: true,
            onConfirm: async () => {
              await save.discard();
            },
          }}
          onClose={() => setConfirmDiscard(false)}
        />
      )}
      {save.conflict && conflictOpen && (
        <NoteConflictModal
          mine={save.body}
          current={save.conflict.current}
          mode={save.conflict.attempted.type === "descartar" ? "descartar" : "salvar"}
          onDiscardAgain={() => void save.resolveConflict("descartar")}
          onReload={() => void save.resolveConflict("servidor")}
          onOverwrite={() => void save.resolveConflict("minha")}
          onClose={() => setConflictOpen(false)}
        />
      )}
    </div>
    {showPending && <PendingDrafts save={save} onRecoverDraft={onRecoverDraft} />}
    </>
  );
}
