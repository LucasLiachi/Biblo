import type { Delivery, Id, RevisionSummary } from "./types";

/**
 * "Descartar alterações" (§ 3.3): a última revisão que não é autosave.
 * O chamador restaura esta revisão (se houve autosave depois dela) ou só recarrega o conteúdo.
 */
export function lastNonAutosave<T extends RevisionSummary>(revisions: readonly T[]): T | null {
  const sorted = [...revisions].sort((a, b) => b.number - a.number);
  return sorted.find((r) => r.type !== "autosave") ?? null;
}

/** "Desfazer" de uma entrega: restaurar a revisão anterior. Entrega `criar` não tem anterior (arquivar a nota). */
export function undoTarget(delivery: Pick<Delivery, "previous_revision_id">): Id | null {
  return delivery.previous_revision_id;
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
