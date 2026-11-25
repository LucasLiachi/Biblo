import type { MoveImpact } from "../api/v1";

const list = (items: string[], max = 5) =>
  items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} e mais ${items.length - max}`;

/** Algo no impacto impede o move (o servidor recusaria com 409/422). */
export function moveBlocked(impact: MoveImpact): boolean {
  return (
    impact.attachments_shared.length > 0 ||
    impact.attachments_conflict.length > 0 ||
    impact.deliveries > 0 ||
    impact.contract_errors.length > 0
  );
}

/** Texto da confirmação de mover a nota para outra biblioteca (o que muda, o que quebra, o que impede). */
export function describeMoveImpact(impact: MoveImpact, library: string): string {
  const lines = [`A nota vai para a biblioteca "${library}" com o mesmo id e um registro no histórico.`];
  if (impact.backlinks_lost.length)
    lines.push(`${impact.backlinks_lost.length} nota(s) daqui ficam com o link sem destino: ${list(impact.backlinks_lost.map((b) => b.title))}.`);
  if (impact.unresolved_after.length)
    lines.push(`Links desta nota sem destino lá: ${list(impact.unresolved_after)}.`);
  if (impact.attachments_moved.length) lines.push(`Anexos que vão junto: ${list(impact.attachments_moved)}.`);
  if (impact.attachments_shared.length)
    lines.push(`Impede o move: anexos usados também por outras notas (${list(impact.attachments_shared)}).`);
  if (impact.attachments_conflict.length)
    lines.push(`Impede o move: já existem anexos com estes nomes lá (${list(impact.attachments_conflict)}); renomeie um dos dois.`);
  if (impact.deliveries > 0) lines.push("Impede o move: a nota veio de uma entrega do Vegapunk e fica na biblioteca de origem.");
  if (impact.contract_errors.length)
    lines.push(`Impede o move: a biblioteca de destino exige o CONTRATO (${list(impact.contract_errors.map((e) => e.msg), 3)}).`);
  return lines.join("\n");
}
