import type { DiffLine, NoteRevision } from "../api/v1";
// Diff de linhas puro (LCS) do pacote v1; o mesmo que o mock usa para `/notes/{id}/diff`.
import { diffLines } from "../api/v1/wiki";
import type { Conflict } from "../types";
import { DialogFrame } from "./Dialog";

interface ConflictModalProps {
  conflict: Conflict;
  onKeepMine: () => void;
  onUseDisk: () => void;
  onSaveCopy: () => void;
  onClose: () => void;
}

/** 409 do If-Match: o arquivo mudou fora do Biblo. Nada é sobrescrito sem escolha explícita. */
export function ConflictModal({ conflict, onKeepMine, onUseDisk, onSaveCopy, onClose }: ConflictModalProps) {
  return (
    <DialogFrame title="Conflito de versões" onClose={onClose} wide>
      <p>
        <code>{conflict.path}</code> foi alterado fora do Biblo (VS Code, Git ou outro processo) enquanto você editava. O autosave
        está pausado até você escolher.
      </p>
      <div className="conflict-grid">
        <div>
          <h3>Sua versão (no editor)</h3>
          <pre>{conflict.mine}</pre>
        </div>
        <div>
          <h3>Versão atual do disco</h3>
          <pre>{conflict.theirs}</pre>
        </div>
      </div>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onSaveCopy}>Salvar a minha como cópia</button>
        <button type="button" className="btn btn-secondary" onClick={onUseDisk}>Usar a do disco</button>
        <button type="button" className="btn btn-primary" onClick={onKeepMine}>Manter a minha</button>
      </div>
    </DialogFrame>
  );
}

interface NoteConflictModalProps {
  /** O que está no editor agora. */
  mine: string;
  /** Revisão atual no servidor, do corpo do 409 (`ConflictErrorV1.current`). */
  current: NoteRevision | null;
  /** `descartar`: o 409 veio do Descartar; "manter a minha" some e entra "Descartar de novo". */
  mode?: "salvar" | "descartar";
  onReload: () => void;
  onOverwrite: () => void;
  onDiscardAgain?: () => void;
  /** "Decidir depois": fecha sem escolher; o conflito (e a pausa do autosave) continua. */
  onClose: () => void;
}

const formatDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("pt-BR");
};

/** Diff em `<figure>` com legenda visível (− só no servidor, + só na sua). Reusado pela lista de rascunhos da SaveBar. */
export function DiffView({ lines }: { lines: DiffLine[] }) {
  if (!lines.some((l) => l.op !== "equal")) return <p>O texto é igual; mudaram só outros campos da nota.</p>;
  return (
    <figure className="conflict-diff" style={{ margin: 0 }}>
      <figcaption>Diferenças: − só no servidor, + só na sua versão</figcaption>
      <pre>
      {lines.map((l, i) =>
        l.op === "equal" ? (
          <div key={i} className="diff-line">{"  "}{l.text}</div>
        ) : l.op === "remove" ? (
          <div key={i} className="diff-line diff-remove" style={{ background: "var(--status-danger-bg)" }}>
            <span aria-hidden="true">− </span>
            <span className="visually-hidden">Só no servidor: </span>
            <del>{l.text}</del>
          </div>
        ) : (
          <div key={i} className="diff-line diff-add" style={{ background: "var(--status-success-bg, var(--input-bg))" }}>
            <span aria-hidden="true">+ </span>
            <span className="visually-hidden">Só na sua: </span>
            <ins>{l.text}</ins>
          </div>
        ),
      )}
      </pre>
    </figure>
  );
}

/** Diff entre o corpo no servidor e o seu. */
export function NoteDiff({ server, mine }: { server: string; mine: string }) {
  return <DiffView lines={diffLines(server, mine)} />;
}

/**
 * 409 da API v1: a `current_revision` mudou (outra aba, renomeação de link, entrega do Vegapunk).
 * Mostra a revisão atual e o diff para a sua versão; nada é sobrescrito sem escolha explícita.
 * O primeiro botão (foco inicial) é o que não perde nada.
 */
export function NoteConflictModal({ mine, current, mode = "salvar", onReload, onOverwrite, onDiscardAgain, onClose }: NoteConflictModalProps) {
  const discarding = mode === "descartar";
  return (
    <DialogFrame title="Conflito de versões" onClose={onClose} wide>
      {current ? (
        <p>
          {discarding ? "A nota mudou antes de você descartar" : "A nota mudou enquanto você editava"}: agora está na <strong>v{current.number}</strong> ({current.type}, por {current.author},{" "}
          {formatDate(current.created_at)}). O autosave está pausado até você escolher.
        </p>
      ) : (
        <p>A nota mudou enquanto você editava, mas o servidor não enviou a versão atual. O autosave está pausado até você escolher.</p>
      )}
      {current && <DiffView lines={diffLines(current.body, mine)} />}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Decidir depois</button>
        <button type="button" className="btn btn-secondary" onClick={onReload}>Recarregar a versão do servidor</button>
        {discarding ? (
          <button type="button" className="btn btn-primary" onClick={onDiscardAgain}>Descartar de novo</button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={onOverwrite}>Manter a minha e salvar por cima</button>
        )}
      </div>
    </DialogFrame>
  );
}
