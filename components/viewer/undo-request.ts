// A ponte entre quem pede para desfazer uma operação (a janela do histórico) e a faixa da operação, o
// único lugar onde se desfaz. Fora do React porque os dois não têm nada em comum na página.

type Handler = (id: string) => void
let strip: Handler | null = null

/** A faixa se registra ao montar. Devolve a função que a tira. */
export function onUndoRequest(handler: Handler): () => void {
  strip = handler
  return () => {
    if (strip === handler) strip = null
  }
}

/** A página tem a faixa: quem vê gere as propriedades, e a nota é de uma base suportada. */
export const canOpenUndo = (): boolean => strip !== null

/**
 * Abre na faixa a prévia de desfazer a operação `id`: abre o bloco Propriedades e leva o foco para lá.
 * Quem chama fecha antes o que cobre a página, no mesmo evento. `false` = a página não tem a faixa.
 */
export function openUndoPreview(id: string): boolean {
  if (!strip) return false
  strip(id)
  return true
}
