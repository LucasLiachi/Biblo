import type { Delivery, Id, RevisionSummary } from "./types";

/**
 * "Descartar alterações" (§ 3.3): a última revisão que não é autosave.
 * O chamador restaura esta revisão (se houve autosave depois dela) ou só recarrega o conteúdo.
 */
export function lastNonAutosave<T extends RevisionSummary>(revisions: readonly T[]): T | null {
  const sorted = [...revisions].sort((a, b) => b.number - a.number);
  return sorted.find((r) => r.type !== "autosave") ?? null;
}

export type UndoAction =
  /** `revisar`: restaurar a revisão anterior à entrega (`revisions.restore`), que vira uma revisão `restauracao`. */
  | { action: "restaurar"; note_id: Id; revision_id: Id }
  /** `criar`: não há revisão anterior; desfazer = arquivar a nota (`notes.archive`), depois de o humano confirmar. */
  | { action: "arquivar"; note_id: Id; requires_confirmation: true };

/** O que o botão "Desfazer" de uma entrega deve fazer (contrato da spec do banco). */
export function undoTarget(delivery: Pick<Delivery, "type" | "note_id" | "previous_revision_id">): UndoAction {
  if (delivery.type === "revisar" && delivery.previous_revision_id)
    return { action: "restaurar", note_id: delivery.note_id, revision_id: delivery.previous_revision_id };
  return { action: "arquivar", note_id: delivery.note_id, requires_confirmation: true };
}

/** Valor do cabeçalho `If-Match` para uma revisão (ETag forte: número entre aspas). */
export function ifMatch(revision: number): string {
  return `"${revision}"`;
}

/** Lê o número da revisão de um `If-Match`/`ETag` (`"7"`, `W/"7"` ou `7`). */
export function parseRevisionTag(value: string | null): number | null {
  if (!value) return null;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(value.trim());
  return m ? Number(m[1]) : null;
}
