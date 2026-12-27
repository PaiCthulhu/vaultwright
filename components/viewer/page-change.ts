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
