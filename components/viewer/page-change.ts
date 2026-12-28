// A ponte entre quem muda a estrutura ou a configuração das propriedades (o bloco Propriedades) e o vigia
// da página (`PageWatcher`), que consulta logo em vez de esperar o ritmo ocioso. Fora do React porque os
// dois não têm nada em comum na página, como em `undo-request.ts`.

type Handler = () => void
let watcher: Handler | null = null

/** O vigia se registra ao montar. Devolve a função que o tira. */
export function onPageChangeExpected(handler: Handler): () => void {
  watcher = handler
  return () => {
    if (watcher === handler) watcher = null
  }
}

/** Um build que muda a página vem aí. Sem vigia (página pendente, grafo aberto), nada a fazer. */
export function expectPageChange(): void {
  watcher?.()
}

type ConfirmedHandler = (builtFrom: number) => void
let confirmed: ConfirmedHandler | null = null

/** A faixa de comentários se registra ao montar. Devolve a função que a tira. */
export function onPageConfirmed(handler: ConfirmedHandler): () => void {
  confirmed = handler
  return () => {
    if (confirmed === handler) confirmed = null
  }
}

/**
 * O vigia conferiu que a página mostrada é a do disco. Ela tem tudo o que foi gravado no vault antes de
 * `builtFrom` (o começo do último build que terminou, no relógio do servidor).
 */
export function pageConfirmed(builtFrom: number): void {
  confirmed?.(builtFrom)
}
