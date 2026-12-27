// O link que o app grava para citar uma nota, no índice de relações e nas operações de estrutura.
// Sem `node:fs`.
import { valueCitesImage } from './image-value'
import type { LinkResolver } from './link-resolver'
import { wikilinkTarget } from '../lib/wikilink-label'

/**
 * O link de uma nota pelo nome do arquivo, senão pelo caminho: só vale o que, lido de volta, leva a
 * ela, e que não se leria como imagem do vault (a API não o gravaria).
 */
export function linkOf(notePath: string, resolver: Pick<LinkResolver, 'resolve'>): string | null {
  for (const name of [notePath.slice(notePath.lastIndexOf('/') + 1), notePath]) {
    const link = `[[${name}]]`
    if (wikilinkTarget(link) === name && resolver.resolve(name) === notePath && !valueCitesImage(link)) return link
  }
  return null
}
