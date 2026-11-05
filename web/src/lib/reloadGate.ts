/**
 * `useSave().reload()` devolve uma Promise. Quem muda a nota por fora do editor (restaurar, propriedades, desfazer
 * entrega) chama `track(save.reload())`, e quem troca de nota chama `await settled()` antes, para não largar a nota
 * no meio da recarga (o rascunho recarregado iria para a nota errada).
 */
export function createReloadGate() {
  let current: Promise<unknown> | null = null;
  return {
    track(p: Promise<unknown>): void {
      current = p;
    },
    async settled(): Promise<void> {
      const p = current;
      if (!p) return;
      try {
        await p;
      } catch {
        /* o erro da recarga aparece no próprio useSave */
      }
    },
  };
}
